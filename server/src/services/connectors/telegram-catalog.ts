import { createHash } from "node:crypto";
import {
  chatEndpoints,
  toolCatalogEntries,
  toolConnectionInstalls,
  toolConnections,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  type Db,
} from "@paperclipai/db";
import { TELEGRAM_TOOLS } from "@paperclipai/shared";
import { and, eq, sql } from "drizzle-orm";
import { measureRunPhase } from "../execution-preparation-timing.js";
import type {
  ToolGatewayDescriptor,
  ToolGatewaySession,
} from "../tool-gateway.js";
import {
  resolveTelegramTaskAuthorization,
  telegramEndpointCandidates,
  type TelegramTaskAuthorization,
} from "./telegram-authority.js";

const catalogDefinitions = TELEGRAM_TOOLS.map((tool) => ({
  tool,
  hash: createHash("sha256")
    .update(
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        risk: tool.risk,
      }),
    )
    .digest("hex"),
}));

export async function prepareTelegramEndpoints<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += 2) {
    const batch = items.slice(i, i + 2);
    const batchResults = await Promise.all(batch.map((item) => fn(item)));
    results.push(...batchResults);
  }
  return results;
}

export async function telegramBotCatalogEntriesByConnection(
  db: Db,
  companyId: string,
  connectionIds: readonly string[],
): Promise<Map<string, boolean>> {
  const uniqueConnectionIds = [...new Set(connectionIds.filter(Boolean))];
  const result = new Map<string, boolean>();
  if (uniqueConnectionIds.length === 0) return result;
  const entries = await db
    .select({
      connectionId: toolCatalogEntries.connectionId,
      name: toolCatalogEntries.name,
      versionHash: toolCatalogEntries.versionHash,
    })
    .from(toolCatalogEntries)
    .where(
      and(
        eq(toolCatalogEntries.companyId, companyId),
        sql`${toolCatalogEntries.connectionId} = any(string_to_array(${uniqueConnectionIds.join(",")}, ',')::uuid[])`,
      ),
    );
  const hashesByConnection = new Map<string, Map<string, string | null>>();
  for (const entry of entries) {
    if (!entry.connectionId) continue;
    let map = hashesByConnection.get(entry.connectionId);
    if (!map) {
      map = new Map();
      hashesByConnection.set(entry.connectionId, map);
    }
    map.set(entry.name, entry.versionHash);
  }
  for (const connectionId of uniqueConnectionIds) {
    const hashes = hashesByConnection.get(connectionId);
    result.set(
      connectionId,
      Boolean(
        hashes &&
          catalogDefinitions.every(
            ({ tool, hash }) => hashes.get(`telegram_bot:${tool.name}`) === hash,
          ),
      ),
    );
  }
  return result;
}

export async function telegramBotCatalogIsCurrent(
  db: Db,
  endpoint: { id: string; companyId: string; connectionId: string },
): Promise<boolean> {
  const [entriesCurrent, profiles] = await Promise.all([
    telegramBotCatalogEntriesByConnection(db, endpoint.companyId, [
      endpoint.connectionId,
    ]),
    db
      .select({ id: toolProfiles.id })
      .from(toolProfiles)
      .where(
        and(
          eq(toolProfiles.companyId, endpoint.companyId),
          eq(toolProfiles.profileKey, `telegram-bot:${endpoint.id}`),
        ),
      )
      .limit(1),
  ]);
  return (
    profiles.length > 0 && entriesCurrent.get(endpoint.connectionId) === true
  );
}

export async function syncTelegramBotTools(
  tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
  endpoint: typeof chatEndpoints.$inferSelect,
  userId: string,
  enabled: boolean,
) {
  const [connection] = await tx
    .select()
    .from(toolConnections)
    .where(
      and(
        eq(toolConnections.companyId, endpoint.companyId),
        eq(toolConnections.id, endpoint.connectionId),
      ),
    );
  if (!connection) return;

  await measureRunPhase("connectors.telegram.catalog.lock", () =>
    tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`telegram-catalog:${endpoint.id}`}, 0))`,
    ),
  );
  const existingEntries = await measureRunPhase(
    "connectors.telegram.catalog.entries",
    () =>
      tx
        .select()
        .from(toolCatalogEntries)
        .where(eq(toolCatalogEntries.connectionId, connection.id)),
  );
  const entriesByName = new Map(
    existingEntries.map((entry) => [entry.name, entry]),
  );

  const now = new Date();
  const changedRows: Array<typeof toolCatalogEntries.$inferInsert> = [];
  for (const { tool, hash } of catalogDefinitions) {
    const entryName = `telegram_bot:${tool.name}`;
    const existing = entriesByName.get(entryName);
    if (existing?.versionHash === hash) continue;
    changedRows.push({
      companyId: endpoint.companyId,
      applicationId: connection.applicationId,
      connectionId: connection.id,
      entryKind: "tool" as const,
      name: entryName,
      toolName: tool.name,
      title: tool.description.split(".")[0],
      description: tool.description,
      inputSchema: tool.inputSchema,
      riskLevel: tool.risk === "read" ? ("read" as const) : ("write" as const),
      isReadOnly: tool.risk === "read",
      isWrite: tool.risk !== "read",
      versionHash: hash,
      schemaHash: hash,
      status: existing
        ? existing.status
        : enabled
          ? ("active" as const)
          : ("removed" as const),
      reviewedByUserId: existing ? existing.reviewedByUserId : userId,
      reviewedAt: existing ? existing.reviewedAt : now,
      updatedAt: now,
    });
  }

  if (changedRows.length > 0) {
    await tx
      .insert(toolCatalogEntries)
      .values(changedRows)
      .onConflictDoUpdate({
        target: [toolCatalogEntries.connectionId, toolCatalogEntries.name],
        set: {
          title: sql`excluded.title`,
          description: sql`excluded.description`,
          inputSchema: sql`excluded.input_schema`,
          riskLevel: sql`excluded.risk_level`,
          isReadOnly: sql`excluded.is_read_only`,
          isWrite: sql`excluded.is_write`,
          versionHash: sql`excluded.version_hash`,
          schemaHash: sql`excluded.schema_hash`,
          status: toolCatalogEntries.status,
          reviewedByUserId: toolCatalogEntries.reviewedByUserId,
          reviewedAt: toolCatalogEntries.reviewedAt,
          updatedAt: now,
        },
      });
  }

  const profileKey = `telegram-bot:${endpoint.id}`;
  const [priorProfile] = await tx
    .select()
    .from(toolProfiles)
    .where(
      and(
        eq(toolProfiles.companyId, endpoint.companyId),
        eq(toolProfiles.profileKey, profileKey),
      ),
    );
  if (priorProfile) return;

  const [profile] = await tx
    .insert(toolProfiles)
    .values({
      companyId: endpoint.companyId,
      profileKey,
      name: `Telegram bot ${endpoint.id}`,
      description: "Task-scoped tools using this Telegram bot connection",
      defaultAction: "deny",
      status: enabled ? "active" : "disabled",
      metadata: { telegramChatEndpointId: endpoint.id },
    })
    .onConflictDoUpdate({
      target: [toolProfiles.companyId, toolProfiles.profileKey],
      set: {
        description:
          "Task-scoped Telegram tools; existing action policies remain in effect.",
      },
    })
    .returning();

  if (enabled && endpoint.assignedAgentId) {
    await tx
      .insert(toolConnectionInstalls)
      .values({
        companyId: endpoint.companyId,
        connectionId: connection.id,
        targetType: "agent",
        targetId: endpoint.assignedAgentId,
        createdByUserId: userId,
      })
      .onConflictDoNothing();
  }

  if (!profile) return;

  const [existingEntry] = await tx
    .select({ id: toolProfileEntries.id })
    .from(toolProfileEntries)
    .where(
      and(
        eq(toolProfileEntries.companyId, endpoint.companyId),
        eq(toolProfileEntries.profileId, profile.id),
        eq(toolProfileEntries.connectionId, connection.id),
      ),
    )
    .limit(1);

  if (!existingEntry) {
    await tx.insert(toolProfileEntries).values({
      companyId: endpoint.companyId,
      profileId: profile.id,
      selectorType: "connection",
      connectionId: connection.id,
      effect: "include",
    });
  }

  if (enabled && endpoint.assignedAgentId) {
    await tx
      .insert(toolProfileBindings)
      .values({
        companyId: endpoint.companyId,
        profileId: profile.id,
        targetType: "agent",
        targetId: endpoint.assignedAgentId,
        createdByUserId: userId,
      })
      .onConflictDoNothing();
  }
}

export async function telegramToolsForSession(
  db: Db,
  session: ToolGatewaySession,
  candidateConnectionIds?: ReadonlySet<string>,
  catalogEntryIds?: Iterable<string>,
): Promise<ToolGatewayDescriptor[]> {
  if (!session.agentId || !session.runId || !session.issueId) return [];

  const candidates = await telegramEndpointCandidates(
    db,
    session.companyId,
    session.agentId,
    session.runId,
    candidateConnectionIds,
  );
  if (candidates.length === 0) return [];

  const authorized: TelegramTaskAuthorization[] = [];
  await prepareTelegramEndpoints(candidates, async (candidate) => {
    try {
      const auth = await resolveTelegramTaskAuthorization(db, {
        companyId: session.companyId,
        agentId: session.agentId!,
        runId: session.runId!,
        issueId: session.issueId!,
        endpointId: candidate.id,
        identityContextId: session.identityContextId,
      });
      authorized.push(auth);
    } catch {
      // Unlinked or unauthorized endpoint is excluded from discovery.
    }
  });

  if (authorized.length === 0) return [];

  const entriesCurrent = await telegramBotCatalogEntriesByConnection(
    db,
    session.companyId,
    authorized.map((a) => a.endpoint.connectionId),
  );

  const staleAuths = authorized.filter(
    (auth) => !entriesCurrent.get(auth.endpoint.connectionId),
  );
  await prepareTelegramEndpoints(staleAuths, async (auth) => {
    await db.transaction((tx) =>
      syncTelegramBotTools(tx, auth.endpoint, auth.userId, true),
    );
  });

  const connectionIds = authorized.map((a) => a.endpoint.connectionId);
  const entryIdList = catalogEntryIds ? [...catalogEntryIds] : [];
  const entries = await db
    .select()
    .from(toolCatalogEntries)
    .where(
      and(
        eq(toolCatalogEntries.companyId, session.companyId),
        sql`${toolCatalogEntries.connectionId} = any(string_to_array(${connectionIds.join(",")}, ',')::uuid[])`,
        ...(entryIdList.length > 0
          ? [
              sql`${toolCatalogEntries.id} = any(string_to_array(${entryIdList.join(",")}, ',')::uuid[])`,
            ]
          : []),
      ),
    );

  const authByConn = new Map(
    authorized.map((a) => [a.endpoint.connectionId, a]),
  );
  const multiEndpoint = authorized.length > 1;
  const descriptors: ToolGatewayDescriptor[] = [];

  for (const entry of entries) {
    if (!entry.connectionId || !entry.name.startsWith("telegram_bot:")) continue;
    const auth = authByConn.get(entry.connectionId);
    if (!auth) continue;
    const upstreamToolName =
      entry.toolName ?? entry.name.slice("telegram_bot:".length);
    const toolDef = TELEGRAM_TOOLS.find((t) => t.name === upstreamToolName);
    descriptors.push({
      name: multiEndpoint
        ? `telegram-bot.${auth.endpoint.id}:${upstreamToolName}`
        : upstreamToolName,
      displayName: entry.title ?? upstreamToolName,
      description: entry.description ?? "",
      parametersSchema: (entry.inputSchema as Record<string, unknown>) ?? {},
      pluginId: `telegram-bot:${auth.endpoint.id}`,
      providerType: "paperclip_telegram_chat",
      risk: toolDef?.risk === "read" ? "read" : "write",
      applicationId: entry.applicationId ?? undefined,
      applicationKey: "telegram-chat",
      applicationDisplayName: "Telegram bot",
      connectionId: entry.connectionId,
      catalogEntryId: entry.id,
      upstreamToolName,
      providerMetadata: {
        endpointId: auth.endpoint.id,
        botUserId: auth.botUserId,
        telegramUserId: auth.telegramUserId,
      },
    });
  }

  return descriptors;
}
