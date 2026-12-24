import { chatSdkState, type Db } from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  chatSdkCacheStorageKey,
  decodeChatSdkCacheValue,
  encodeChatSdkCacheEnvelope,
} from "../chat-sdk-state.js";
import {
  teamsConversationRouteStateKey,
  validateTrustedTeamsServiceUrl,
  type DiscoveredTeamsSiblingChannel,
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
