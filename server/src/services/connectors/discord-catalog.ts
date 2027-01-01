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
import { DISCORD_TOOLS } from "@paperclipai/shared";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { measureRunPhase } from "../execution-preparation-timing.js";
import type {
  ToolGatewayDescriptor,
  ToolGatewaySession,
} from "../tool-gateway.js";
import {
  discordEndpointCandidates,
  resolveDiscordTaskAuthorization,
  type DiscordTaskAuthorization,
} from "./discord-authority.js";
import { prepareDiscordEndpoints } from "./discord-endpoint-preparation.js";

const catalogDefinitions = DISCORD_TOOLS.map((tool) => ({
  tool,
  hash: createHash("sha256")
    .update(
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        risk: tool.risk,
        permissions: tool.permissions,
      }),
    )
    .digest("hex"),
}));

export async function discordBotCatalogEntriesByConnection(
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
        inArray(toolCatalogEntries.connectionId, uniqueConnectionIds),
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
            ({ tool, hash }) => hashes.get(`discord_bot:${tool.name}`) === hash,
          ),
      ),
    );
  }
  return result;
}

export async function discordBotCatalogIsCurrent(
  db: Db,
  endpoint: { id: string; companyId: string; connectionId: string },
): Promise<boolean> {
  const [entriesCurrent, profiles] = await Promise.all([
    discordBotCatalogEntriesByConnection(db, endpoint.companyId, [
      endpoint.connectionId,
    ]),
    db
      .select({ id: toolProfiles.id })
      .from(toolProfiles)
      .where(
        and(
          eq(toolProfiles.companyId, endpoint.companyId),
          eq(toolProfiles.profileKey, `discord-bot:${endpoint.id}`),
        ),
      )
      .limit(1),
  ]);
  return (
    profiles.length > 0 && entriesCurrent.get(endpoint.connectionId) === true
  );
}

export async function syncDiscordBotTools(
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

  await measureRunPhase("connectors.discord.catalog.lock", () =>
    tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`discord-catalog:${endpoint.id}`}, 0))`,
    ),
  );
  const existingEntries = await measureRunPhase(
    "connectors.discord.catalog.entries",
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
    const entryName = `discord_bot:${tool.name}`;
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
    await measureRunPhase("connectors.discord.catalog.write", () =>
      tx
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
        }),
    );
  }

  const profileKey = `discord-bot:${endpoint.id}`;
  const [priorProfile] = await measureRunPhase(
    "connectors.discord.catalog.profile",
    () =>
      tx
        .select()
        .from(toolProfiles)
        .where(
          and(
            eq(toolProfiles.companyId, endpoint.companyId),
            eq(toolProfiles.profileKey, profileKey),
          ),
        ),
  );
  if (priorProfile) return;

  const [profile] = await tx
    .insert(toolProfiles)
    .values({
      companyId: endpoint.companyId,
      profileKey,
      name: `Discord bot ${endpoint.id}`,
      description: "Task-scoped tools using this bot's App connection",
      defaultAction: "deny",
      status: enabled ? "active" : "disabled",
      metadata: { discordChatEndpointId: endpoint.id },
    })
    .onConflictDoUpdate({
      target: [toolProfiles.companyId, toolProfiles.profileKey],
      set: {
        description:
          "Task-scoped Discord tools; existing action policies remain in effect.",
      },
    })
    .returning();

  // Provision defaults once. Removing a binding/entry or setting Off / Ask first
  // is an operator decision; resolving a retained run must never restore revoked grants.
  if (enabled) {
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

  const [existingEntry] = await tx
    .select({ id: toolProfileEntries.id })
    .from(toolProfileEntries)
    .where(
      and(
        eq(toolProfileEntries.companyId, endpoint.companyId),
        eq(toolProfileEntries.profileId, profile!.id),
        eq(toolProfileEntries.connectionId, connection.id),
      ),
    );
  if (!existingEntry) {
    await tx
      .insert(toolProfileEntries)
      .values({
        companyId: endpoint.companyId,
        profileId: profile!.id,
        selectorType: "connection",
        connectionId: connection.id,
        effect: "include",
      })
      .onConflictDoNothing();
  }
  await tx
    .insert(toolProfileBindings)
    .values({
      companyId: endpoint.companyId,
      profileId: profile!.id,
      targetType: "agent",
      targetId: endpoint.assignedAgentId,
      createdByUserId: userId,
      metadata: { discordChatEndpointId: endpoint.id },
    })
    .onConflictDoNothing();
}

async function discordToolsForEndpoint(
  db: Db,
  session: Pick<
    ToolGatewaySession,
    | "companyId"
    | "agentId"
    | "runId"
    | "issueId"
    | "identityContextId"
    | "approvedSlackInvocationId"
  >,
  endpointId: string,
  entryIds?: readonly string[],
): Promise<ToolGatewayDescriptor[]> {
  if (!session.agentId || !session.runId || !session.issueId) return [];
  let authority: DiscordTaskAuthorization;
  try {
    authority = await resolveDiscordTaskAuthorization(db, {
      endpointId,
      companyId: session.companyId,
      agentId: session.agentId,
      runId: session.runId,
      issueId: session.issueId,
      identityContextId: session.identityContextId,
      approvedInvocationId: session.approvedSlackInvocationId,
    });
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "status" in error &&
      error.status === 403
    ) {
      return [];
    }
    throw error;
  }

  const entries = await db
    .select({
      entry: toolCatalogEntries,
      applicationId: toolConnections.applicationId,
    })
    .from(toolCatalogEntries)
    .innerJoin(
      toolConnections,
      eq(toolConnections.id, toolCatalogEntries.connectionId),
    )
    .where(
      and(
        eq(toolCatalogEntries.companyId, session.companyId),
        eq(toolCatalogEntries.connectionId, authority.endpoint.connectionId),
        entryIds && inArray(toolCatalogEntries.id, [...entryIds]),
        eq(toolCatalogEntries.status, "active"),
        isNull(toolCatalogEntries.quarantinedAt),
      ),
    );

  return entries
    .filter(({ entry }) => DISCORD_TOOLS.some((t) => t.name === entry.toolName))
    .map(({ entry, applicationId }) => ({
      name: `discord-bot.${authority.endpoint.id}:${entry.toolName}`,
      displayName: entry.title ?? entry.toolName,
      description: entry.description ?? "",
      parametersSchema: entry.inputSchema,
      pluginId: `discord-bot:${authority.endpoint.id}`,
      providerType: "paperclip_discord_chat",
      risk: entry.riskLevel === "read" ? "read" : "write",
      applicationId,
      applicationKey: "discord-chat",
      applicationDisplayName: "Discord bot",
      connectionId: authority.endpoint.connectionId,
      catalogEntryId: entry.id,
      upstreamToolName: entry.toolName,
      providerMetadata: { endpointId: authority.endpoint.id },
    }));
}

export async function discordToolsForSession(
  db: Db,
  session: Parameters<typeof discordToolsForEndpoint>[1],
  candidateConnectionIds?: ReadonlySet<string>,
  entryIds?: readonly string[],
): Promise<ToolGatewayDescriptor[]> {
  if (!session.agentId || !session.runId || !session.issueId) return [];
  if (candidateConnectionIds?.size === 0) return [];
  const endpoints = await discordEndpointCandidates(db, {
    companyId: session.companyId,
    agentId: session.agentId,
  });
  const filtered = candidateConnectionIds
    ? endpoints.filter((endpoint) =>
        candidateConnectionIds.has(endpoint.connectionId),
      )
    : endpoints;
  if (!filtered.length) return [];
  return prepareDiscordEndpoints(filtered, (endpoint) =>
    discordToolsForEndpoint(db, session, endpoint.id, entryIds),
  );
}
