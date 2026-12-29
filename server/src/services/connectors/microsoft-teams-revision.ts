import { createHash } from "node:crypto";
import {
  chatEndpointResources,
  chatIdentityLinks,
  connectionGrants,
  toolCatalogEntries,
  toolMcpGateways,
  toolPolicies,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  type Db,
} from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { textAsUuid } from "../../database-id-filter.js";
import { memoizeMicrosoftTeamsPreparationRevision } from "./microsoft-teams-authority.js";

export function computeMicrosoftTeamsAuthorityRevisionHash(input: {
  endpointStatus: string;
  endpointAssignedAgentId: string | null;
  issueAssigneeAgentId: string | null;
  allowDirectMessages: boolean;
  allowGroupChats: boolean;
  conversationSessionGeneration: number | null;
  userId: string;
  teamsUserId: string;
  tenantId: string;
  clientId: string;
  clientSecret: string;
  revisionDigest: string | undefined;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.endpointStatus,
        input.endpointAssignedAgentId,
        input.issueAssigneeAgentId,
        input.allowDirectMessages,
        input.allowGroupChats,
        input.conversationSessionGeneration,
        input.userId,
        input.teamsUserId,
        input.tenantId,
        input.clientId,
        input.clientSecret,
        input.revisionDigest,
      ]),
    )
    .digest("hex");
}

export function computeLegacyMicrosoftTeamsAuthorityRevisionHash(input: {
  endpointStatus: string;
  allowDirectMessages: boolean;
  allowGroupChats: boolean;
  conversationSessionGeneration: number | null;
  userId: string;
  teamsUserId: string;
  tenantId: string;
  clientId: string;
  clientSecret: string;
  revisionDigest: string | undefined;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.endpointStatus,
        input.allowDirectMessages,
        input.allowGroupChats,
        input.conversationSessionGeneration,
        input.userId,
        input.teamsUserId,
        input.tenantId,
        input.clientId,
        input.clientSecret,
        input.revisionDigest,
      ]),
    )
    .digest("hex");
}
/** Only authorization fields participate: receiving messages must not reset sessions. */
export async function microsoftTeamsAuthorizationRevision(
  db: Db,
  companyId: string,
  endpointId: string,
  connectionId: string,
  agentId: string,
  userId: string,
  scope?: {
    issueId?: string | null;
    projectId?: string | null;
    gatewayId?: string | null;
  },
) {
  const encodeScopeField = (key: "issueId" | "projectId" | "gatewayId") =>
    scope && key in scope ? [true, scope[key] ?? null] : [false, null];
  const scopeKey = JSON.stringify([
    companyId,
    endpointId,
    connectionId,
    agentId,
    userId,
    encodeScopeField("issueId"),
    encodeScopeField("projectId"),
    encodeScopeField("gatewayId"),
  ]);
  return memoizeMicrosoftTeamsPreparationRevision(
    db,
    { companyId, agentId },
    scopeKey,
    async () => {
      const bindingConditions = [
        eq(toolProfileBindings.companyId, companyId),
        sql`(${toolProfileBindings.targetType} <> 'agent' or ${toolProfileBindings.targetId} = ${agentId})`,
      ];
      if (scope && "gatewayId" in scope) {
        bindingConditions.push(
          scope.gatewayId
            ? sql`(${toolProfileBindings.targetType} <> 'gateway' or ${toolProfileBindings.targetId} = ${scope.gatewayId})`
            : sql`${toolProfileBindings.targetType} <> 'gateway'`,
        );
      } else {
        const excludedGatewayPredicates = [
          sql`(${toolMcpGateways.agentId} is not null and ${toolMcpGateways.agentId} <> ${agentId})`,
        ];
        if (scope && "issueId" in scope) {
          excludedGatewayPredicates.push(
            scope.issueId
              ? sql`(${toolMcpGateways.issueId} is not null and ${toolMcpGateways.issueId} <> ${scope.issueId})`
              : sql`${toolMcpGateways.issueId} is not null`,
          );
        }
        if (scope && "projectId" in scope) {
          excludedGatewayPredicates.push(
            scope.projectId
              ? sql`(${toolMcpGateways.projectId} is not null and ${toolMcpGateways.projectId} <> ${scope.projectId})`
              : sql`${toolMcpGateways.projectId} is not null`,
          );
        }
        bindingConditions.push(
          sql`(${toolProfileBindings.targetType} <> 'gateway' or not exists (
            select 1 from ${toolMcpGateways}
            where ${toolMcpGateways.companyId} = ${companyId}
              and ${toolMcpGateways.id} = ${textAsUuid(toolProfileBindings.targetId)}
              and (${sql.join(excludedGatewayPredicates, sql` or `)})
          ))`,
        );
      }
      if (scope && "issueId" in scope) {
        bindingConditions.push(
          scope.issueId
            ? sql`(${toolProfileBindings.targetType} <> 'issue' or ${toolProfileBindings.targetId} = ${scope.issueId})`
            : sql`${toolProfileBindings.targetType} <> 'issue'`,
        );
      }
      if (scope && "projectId" in scope) {
        bindingConditions.push(
          scope.projectId
            ? sql`(${toolProfileBindings.targetType} <> 'project' or ${toolProfileBindings.targetId} = ${scope.projectId})`
            : sql`${toolProfileBindings.targetType} <> 'project'`,
        );
      }

      const selectorAppliesTo = (
        key: "connectionId" | "agentId",
        expected: string,
      ) => {
        const field = sql.raw(`'${key}'`);
        return sql`(
          coalesce(jsonb_typeof(${toolPolicies.selectors}->${field}), '') <> 'string'
          or ${toolPolicies.selectors}->>${field} = ''
          or ${toolPolicies.selectors}->>${field} = ${expected}
        )`;
      };

      const boundBindings = db.$with("bound_bindings").as(
        db
          .select({
            id: toolProfileBindings.id,
            profileId: toolProfileBindings.profileId,
            targetType: toolProfileBindings.targetType,
            targetId: toolProfileBindings.targetId,
            priority: toolProfileBindings.priority,
          })
          .from(toolProfileBindings)
          .where(and(...bindingConditions)),
      );
      const relevantProfiles = db.$with("relevant_profiles").as(
        db
          .select({
            id: toolProfiles.id,
            profileKey: toolProfiles.profileKey,
            status: toolProfiles.status,
            defaultAction: toolProfiles.defaultAction,
            metadataSource:
              sql<unknown>`${toolProfiles.metadata}->'source'`.as(
                "metadata_source",
              ),
            metadataConnectionId:
              sql<unknown>`${toolProfiles.metadata}->'connectionId'`.as(
                "metadata_connection_id",
              ),
            metadataAgentId:
              sql<unknown>`${toolProfiles.metadata}->'agentId'`.as(
                "metadata_agent_id",
              ),
          })
          .from(toolProfiles)
          .where(
            and(
              eq(toolProfiles.companyId, companyId),
              sql`exists (select 1 from bound_bindings where bound_bindings.profile_id = ${toolProfiles.id})`,
              sql`not (
                coalesce(${toolProfiles.metadata}->>'source', '') = 'connection_intent'
                and coalesce(${toolProfiles.metadata}->>'connectionId', '') <> ''
                and ${toolProfiles.metadata}->>'connectionId' <> ${connectionId}
              )`,
            ),
          ),
      );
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
            kind: connectionGrants.kind,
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
          .select({
            id: toolPolicies.id,
            policyType: toolPolicies.policyType,
            priority: toolPolicies.priority,
            enabled: toolPolicies.enabled,
            selectors: toolPolicies.selectors,
            conditions: toolPolicies.conditions,
            config: sql<unknown>`(${toolPolicies.config} #- '{trustRule,hitCount}' #- '{trustRule,lastHitAt}')`.as(
              "normalized_policy_config",
            ),
          })
          .from(toolPolicies)
          .where(
            and(
              eq(toolPolicies.companyId, companyId),
              selectorAppliesTo("connectionId", connectionId),
              selectorAppliesTo("agentId", agentId),
            ),
          ),
        db
          .select({
            id: relevantProfiles.id,
            profileKey: relevantProfiles.profileKey,
            status: relevantProfiles.status,
            defaultAction: relevantProfiles.defaultAction,
            metadataSource: relevantProfiles.metadataSource,
            metadataConnectionId: relevantProfiles.metadataConnectionId,
            metadataAgentId: relevantProfiles.metadataAgentId,
          })
          .from(relevantProfiles),
        db
          .select({
            id: toolProfileEntries.id,
            profileId: toolProfileEntries.profileId,
            selectorType: toolProfileEntries.selectorType,
            effect: toolProfileEntries.effect,
            applicationId: toolProfileEntries.applicationId,
            connectionId: toolProfileEntries.connectionId,
            catalogEntryId: toolProfileEntries.catalogEntryId,
            toolName: toolProfileEntries.toolName,
            riskLevel: toolProfileEntries.riskLevel,
            conditions: toolProfileEntries.conditions,
          })
          .from(toolProfileEntries)
          .where(
            and(
              eq(toolProfileEntries.companyId, companyId),
              sql`(${toolProfileEntries.selectorType} <> 'connection' or ${toolProfileEntries.connectionId} is null or ${toolProfileEntries.connectionId} = ${connectionId})`,
              sql`exists (select 1 from relevant_profiles where relevant_profiles.id = ${toolProfileEntries.profileId})`,
            ),
          ),
        db
          .select({
            id: boundBindings.id,
            profileId: boundBindings.profileId,
            targetType: boundBindings.targetType,
            targetId: boundBindings.targetId,
            priority: boundBindings.priority,
          })
          .from(boundBindings)
          .where(
            sql`exists (select 1 from relevant_profiles where relevant_profiles.id = ${boundBindings.profileId})`,
          ),
      ];
      const digests = queries.map(
        (query) => sql`(
          select concat_ws('|',
            count(*),
            coalesce(bit_xor(hash_record_extended(revision_row, 1)), 0),
            coalesce(sum(hash_record_extended(revision_row, 2)), 0)
          )
          from (${query.getSQL()}) as revision_row
        )`,
      );
      const [result] = await db
        .with(boundBindings, relevantProfiles)
        .select({
          revision: sql<string>`encode(sha256(convert_to(
            concat_ws(',', ${sql.join(digests, sql`, `)}), 'UTF8'
          )), 'hex')`,
        })
        .from(sql`(values (1)) as revision_scope(value)`);
      return result!.revision;
    },
  );
}
