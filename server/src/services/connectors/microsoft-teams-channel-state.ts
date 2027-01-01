import {
  chatConversations,
  chatEndpointResources,
  chatSdkState,
  type Db,
} from "@paperclipai/db";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  chatSdkCacheStorageKey,
  decodeChatSdkCacheValue,
  encodeChatSdkCacheEnvelope,
} from "../chat-sdk-state.js";
import {
  DEFAULT_TEAMS_CONNECTOR_SERVICE_URL,
  normalizeBaseTeamsConversationId,
  teamsConversationRouteStateKey,
  teamsObject,
  validateTrustedTeamsServiceUrl,
  type DiscoveredTeamsSiblingChannel,
  type TeamsChannelContext,
} from "./microsoft-teams-client.js";

export async function batchPersistDiscoveredTeamsChannels(
  db: Db,
  scope: { companyId: string; endpointId: string },
  channels: readonly DiscoveredTeamsSiblingChannel[],
): Promise<void> {
  if (
    channels.length === 0 ||
    typeof (db as { insert?: unknown }).insert !== "function"
  ) {
    return;
  }
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const now = new Date();
  const rowsByKey = new Map<string, typeof chatSdkState.$inferInsert>();
  const putCacheRow = (logicalKey: string, val: string) => {
    const stateKey = chatSdkCacheStorageKey(logicalKey);
    rowsByKey.set(stateKey, {
      companyId: scope.companyId,
      endpointId: scope.endpointId,
      stateKey,
      version: 1,
      value: encodeChatSdkCacheEnvelope(val),
      expiresAt,
      updatedAt: now,
    });
  };
  for (const ch of channels) {
    if (ch.serviceUrl) {
      try {
        const trusted = validateTrustedTeamsServiceUrl(ch.serviceUrl);
        putCacheRow(teamsConversationRouteStateKey(ch.channelId), trusted);
      } catch {
        // Ignore invalid resource metadata URL.
      }
    }
    if (ch.aadGroupId) {
      putCacheRow(
        `teams:channelContext:${ch.channelId}`,
        JSON.stringify({ teamId: ch.aadGroupId, channelId: ch.channelId }),
      );
    }
  }
  if (rowsByKey.size === 0) return;
  await db
    .insert(chatSdkState)
    .values([...rowsByKey.values()])
    .onConflictDoUpdate({
      target: [chatSdkState.endpointId, chatSdkState.stateKey],
      set: {
        value: sql`excluded.value`,
        expiresAt: sql`excluded.expires_at`,
        version: sql`${chatSdkState.version} + 1`,
        updatedAt: now,
      },
    });
}

export async function batchResolveSeedTeamsServiceUrls(
  db: Db,
  scope: { companyId: string; endpointId: string },
  seeds: ReadonlyArray<{
    seedConversationId: string;
    serviceUrl: string | null;
  }>,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const missing = seeds.filter((seed) => !seed.serviceUrl);
  if (
    missing.length === 0 ||
    typeof (db as { select?: unknown }).select !== "function"
  ) {
    return result;
  }
  const defaultKey = chatSdkCacheStorageKey("teams:serviceUrl:default");
  const keyBySeedConv = new Map<string, string>();
  for (const seed of missing) {
    keyBySeedConv.set(
      seed.seedConversationId,
      chatSdkCacheStorageKey(
        teamsConversationRouteStateKey(seed.seedConversationId),
      ),
    );
  }
  const lookupKeys = [...new Set([...keyBySeedConv.values(), defaultKey])];
  const stateRows = await db
    .select({
      stateKey: chatSdkState.stateKey,
      value: chatSdkState.value,
      version: chatSdkState.version,
      expiresAt: chatSdkState.expiresAt,
    })
    .from(chatSdkState)
    .where(
      and(
        eq(chatSdkState.companyId, scope.companyId),
        eq(chatSdkState.endpointId, scope.endpointId),
        inArray(chatSdkState.stateKey, lookupKeys),
      ),
    );
  const nowMs = Date.now();
  const trustedByStateKey = new Map<string, string>();
  for (const row of Array.isArray(stateRows) ? stateRows : []) {
    if (row.expiresAt && row.expiresAt.getTime() <= nowMs) continue;
    try {
      const cached = decodeChatSdkCacheValue(row);
      if (typeof cached !== "string") continue;
      trustedByStateKey.set(row.stateKey, validateTrustedTeamsServiceUrl(cached));
    } catch {
      // Ignore malformed cached route.
    }
  }
  const defaultRoute = trustedByStateKey.get(defaultKey) ?? null;
  for (const [seedConvId, stateKey] of keyBySeedConv) {
    const resolved = trustedByStateKey.get(stateKey) ?? defaultRoute;
    if (resolved) result.set(seedConvId, resolved);
  }
  return result;
}

export async function batchPreloadTeamsChannelRoutesAndContexts(
  db: Db,
  scope: { companyId: string; endpointId: string },
  uniqueIds: readonly string[],
  resourcesByProviderId: ReadonlyMap<
    string,
    Pick<typeof chatEndpointResources.$inferSelect, "metadata">
  >,
): Promise<{
  serviceUrlsByConversationId: Map<string, string>;
  channelContextsByConversationId: Map<string, TeamsChannelContext>;
}> {
  const serviceUrlsByConversationId = new Map<string, string>();
  const channelContextsByConversationId = new Map<string, TeamsChannelContext>();
  if (uniqueIds.length === 0) {
    return { serviceUrlsByConversationId, channelContextsByConversationId };
  }

  const defaultRouteKey = chatSdkCacheStorageKey("teams:serviceUrl:default");
  const routeKeyById = new Map<string, string>();
  const contextKeyById = new Map<string, string>();
  for (const baseId of uniqueIds) {
    routeKeyById.set(
      baseId,
      chatSdkCacheStorageKey(teamsConversationRouteStateKey(baseId)),
    );
    contextKeyById.set(
      baseId,
      chatSdkCacheStorageKey(`teams:channelContext:${baseId}`),
    );
  }

  const decodedByStateKey = new Map<string, string>();
  if (typeof (db as { select?: unknown }).select === "function") {
    const lookupKeys = [
      ...new Set([
        defaultRouteKey,
        ...routeKeyById.values(),
        ...contextKeyById.values(),
      ]),
    ];
    const stateRows = await db
      .select({
        stateKey: chatSdkState.stateKey,
        value: chatSdkState.value,
        version: chatSdkState.version,
        expiresAt: chatSdkState.expiresAt,
      })
      .from(chatSdkState)
      .where(
        and(
          eq(chatSdkState.companyId, scope.companyId),
          eq(chatSdkState.endpointId, scope.endpointId),
          inArray(chatSdkState.stateKey, lookupKeys),
        ),
      );
    const nowMs = Date.now();
    for (const row of Array.isArray(stateRows) ? stateRows : []) {
      if (row.expiresAt && row.expiresAt.getTime() <= nowMs) continue;
      try {
        const cached = decodeChatSdkCacheValue(row);
        if (typeof cached === "string" && cached.length > 0) {
          decodedByStateKey.set(row.stateKey, cached);
        }
      } catch {
        // Ignore malformed cache envelope.
      }
    }
  }

  const tryTrustedUrl = (candidate: unknown): string | null => {
    if (typeof candidate !== "string" || candidate.length === 0) return null;
    try {
      return validateTrustedTeamsServiceUrl(candidate);
    } catch {
      return null;
    }
  };

  const defaultRoute = tryTrustedUrl(decodedByStateKey.get(defaultRouteKey));
  for (const baseId of uniqueIds) {
    const resourceMeta = teamsObject(resourcesByProviderId.get(baseId)?.metadata);
    const convRoute = tryTrustedUrl(decodedByStateKey.get(routeKeyById.get(baseId)!));
    const metaRoute = tryTrustedUrl(resourceMeta.serviceUrl);
    serviceUrlsByConversationId.set(
      baseId,
      convRoute ?? metaRoute ?? defaultRoute ?? DEFAULT_TEAMS_CONNECTOR_SERVICE_URL,
    );

    const rawCtx = decodedByStateKey.get(contextKeyById.get(baseId)!);
    let resolvedCtx: TeamsChannelContext | null = null;
    if (rawCtx) {
      try {
        const parsed = teamsObject(JSON.parse(rawCtx));
        if (
          typeof parsed.teamId === "string" &&
          parsed.teamId.length > 0 &&
          typeof parsed.channelId === "string" &&
          parsed.channelId.length > 0
        ) {
          resolvedCtx = { teamId: parsed.teamId, channelId: parsed.channelId };
        }
      } catch {
        // Fall through to resource metadata.
      }
    }
    if (!resolvedCtx) {
      const aadGroupId =
        typeof resourceMeta.aadGroupId === "string" && resourceMeta.aadGroupId.length > 0
          ? resourceMeta.aadGroupId
          : typeof resourceMeta.teamAadGroupId === "string" &&
              resourceMeta.teamAadGroupId.length > 0
            ? resourceMeta.teamAadGroupId
            : null;
      if (aadGroupId) {
        resolvedCtx = { teamId: aadGroupId, channelId: baseId };
      }
    }
    if (resolvedCtx) {
      channelContextsByConversationId.set(baseId, resolvedCtx);
    }
  }

  return { serviceUrlsByConversationId, channelContextsByConversationId };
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
  serviceUrlsByConversationId?: ReadonlyMap<string, string>;
  channelContextsByConversationId?: ReadonlyMap<string, TeamsChannelContext>;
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

  const { serviceUrlsByConversationId, channelContextsByConversationId } =
    await batchPreloadTeamsChannelRoutesAndContexts(
      db,
      { companyId, endpointId },
      uniqueIds,
      resourcesByProviderId,
    );

  return {
    resourcesByProviderId,
    conversationsByExternalId,
    serviceUrlsByConversationId,
    channelContextsByConversationId,
  };
}
