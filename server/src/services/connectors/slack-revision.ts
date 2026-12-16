import { and, eq, getTableColumns, sql } from "drizzle-orm";
import {
  chatEndpointResources,
  chatIdentityLinks,
  connectionGrants,
  toolCatalogEntries,
  toolPolicies,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  type Db,
} from "@paperclipai/db";

/** Only authorization fields participate: receiving messages must not reset sessions. */
export async function slackAuthorizationRevision(
  db: Db,
  companyId: string,
  endpointId: string,
  connectionId: string,
  agentId: string,
  userId: string,
) {
  const bindingAppliesToAgent = sql`(${toolProfileBindings.targetType} <> 'agent' or ${toolProfileBindings.targetId} = ${agentId})`;
  const profileBoundToAgent = (profileId: typeof toolProfiles.id | typeof toolProfileEntries.profileId) => sql`exists (
    select 1 from ${toolProfileBindings}
    where ${toolProfileBindings.companyId} = ${companyId}
      and ${toolProfileBindings.profileId} = ${profileId}
      and ${bindingAppliesToAgent}
  )`;
  const selectorAppliesTo = (key: "connectionId" | "agentId", expected: string) => {
    const field = sql.raw(`'${key}'`);
    return sql`(
      coalesce(jsonb_typeof(${toolPolicies.selectors}->${field}), '') <> 'string'
      or ${toolPolicies.selectors}->>${field} = ''
      or ${toolPolicies.selectors}->>${field} = ${expected}
    )`;
  };
  const queries = [
    db
      .select({
        id: chatEndpointResources.id,
        available: chatEndpointResources.availability,
        enabled: chatEndpointResources.enabled,
      })
      .from(chatEndpointResources)
      .where(
        and(
          eq(chatEndpointResources.companyId, companyId),
          eq(chatEndpointResources.endpointId, endpointId),
        ),
      ),
    db
      .select({
        id: chatIdentityLinks.id,
        status: chatIdentityLinks.status,
        user: chatIdentityLinks.paperclipUserId,
        updatedAt: chatIdentityLinks.updatedAt,
      })
      .from(chatIdentityLinks)
      .where(
        and(
          eq(chatIdentityLinks.companyId, companyId),
          eq(chatIdentityLinks.endpointId, endpointId),
          eq(chatIdentityLinks.paperclipUserId, userId),
        ),
      ),
    db
      .select({
        id: connectionGrants.id,
        status: connectionGrants.status,
        updatedAt: connectionGrants.updatedAt,
      })
      .from(connectionGrants)
      .where(
        and(
          eq(connectionGrants.companyId, companyId),
          eq(connectionGrants.connectionId, connectionId),
          eq(connectionGrants.subjectUserId, userId),
        ),
      ),
    db
      .select({
        id: toolCatalogEntries.id,
        hash: toolCatalogEntries.versionHash,
        status: toolCatalogEntries.status,
        quarantine: toolCatalogEntries.quarantinedAt,
      })
      .from(toolCatalogEntries)
      .where(
        and(
          eq(toolCatalogEntries.companyId, companyId),
          eq(toolCatalogEntries.connectionId, connectionId),
        ),
      ),
    db
      .select(getTableColumns(toolPolicies))
      .from(toolPolicies)
      .where(
        and(
          eq(toolPolicies.companyId, companyId),
          selectorAppliesTo("connectionId", connectionId),
          selectorAppliesTo("agentId", agentId),
        ),
      ),
    db
      .select(getTableColumns(toolProfiles))
      .from(toolProfiles)
      .where(
        and(
          eq(toolProfiles.companyId, companyId),
          profileBoundToAgent(toolProfiles.id),
        ),
      ),
    db
      .select(getTableColumns(toolProfileEntries))
      .from(toolProfileEntries)
      .where(
        and(
          eq(toolProfileEntries.companyId, companyId),
          sql`(${toolProfileEntries.selectorType} <> 'connection' or ${toolProfileEntries.connectionId} is null or ${toolProfileEntries.connectionId} = ${connectionId})`,
          profileBoundToAgent(toolProfileEntries.profileId),
        ),
      ),
    db
      .select(getTableColumns(toolProfileBindings))
      .from(toolProfileBindings)
      .where(
        and(
          eq(toolProfileBindings.companyId, companyId),
          bindingAppliesToAgent,
        ),
      ),
  ];
  const digests = queries.map(query => sql`(
    select concat_ws('|',
      count(*),
      coalesce(bit_xor(hash_record_extended(revision_row, 1)), 0),
      coalesce(sum(hash_record_extended(revision_row, 2)), 0)
    )
    from (${query.getSQL()}) as revision_row
  )`);
  const [result] = await db.select({
    revision: sql<string>`encode(sha256(convert_to(
      concat_ws(',', ${sql.join(digests, sql`, `)}), 'UTF8'
    )), 'hex')`,
  }).from(sql`(values (1)) as revision_scope(value)`);
  return result!.revision;
}
