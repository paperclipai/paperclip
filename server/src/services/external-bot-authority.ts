import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import {
  agents, authUsers, companyMemberships, dotAgentBindings, instanceUserRoles, mcpOauthGrants,
  mcpOauthTokens, principalPermissionGrants, type Db,
} from "@paperclipai/db";
import { canConfigureAgentConnection } from "../modules/agent-lifecycle/index.js";
import { authorizationServiceWithRetainedRows, type RetainedAuthorizationRows } from "./authorization.js";
import { instanceSettingsService } from "./instance-settings.js";
import { McpOAuthError, type McpPrincipal } from "./public-mcp/oauth.js";

export function requireGrokRefreshScope(scopes: readonly string[]) {
  if (!scopes.includes("offline_access")) {
    throw new McpOAuthError("invalid_scope", "Grok Bot requires ongoing Paperclip access. Reconnect its MCP plugin with the offline_access scope.");
  }
}

/** Legacy Grok grants with no renewal keep their original access lifetime. */
export const grokGrantAccessIsCurrent = sql<boolean>`case
  when ${mcpOauthGrants.scopes} @> '["offline_access"]'::jsonb then true
  else exists (
    select 1 from ${mcpOauthTokens}
    where ${mcpOauthTokens.grantId} = ${mcpOauthGrants.id}
      and ${mcpOauthTokens.kind} = 'access'
      and ${mcpOauthTokens.expiresAt} > statement_timestamp()
  ) end`;

export async function externalBotEnabled(db: Db, provider: "openai_dot" | "grok_bot", queryOwner?: Pick<Db, "select">) {
  const settings = instanceSettingsService(db);
  const experimental = queryOwner
    ? await settings.getExperimentalReadOnly(queryOwner)
    : await settings.getExperimental();
  return provider === "openai_dot" ? experimental.enableOpenAiDot : experimental.enableGrokBot && experimental.enableNativeRunner;
}

const operatorPermission = "agents:create";
const operatorColumns = {
  membership: {
    companyId: companyMemberships.companyId,
    principalType: companyMemberships.principalType,
    principalId: companyMemberships.principalId,
    membershipRole: companyMemberships.membershipRole,
    status: companyMemberships.status,
  },
  instanceAdmin: { userId: instanceUserRoles.userId, role: instanceUserRoles.role },
  grant: {
    companyId: principalPermissionGrants.companyId,
    principalType: principalPermissionGrants.principalType,
    principalId: principalPermissionGrants.principalId,
    permissionKey: principalPermissionGrants.permissionKey,
    scope: principalPermissionGrants.scope,
  },
};
const operatorAdminJoin = and(
  eq(instanceUserRoles.userId, companyMemberships.principalId),
  eq(instanceUserRoles.role, "instance_admin"),
);
const operatorGrantJoin = and(
  eq(principalPermissionGrants.companyId, companyMemberships.companyId),
  eq(principalPermissionGrants.principalType, companyMemberships.principalType),
  eq(principalPermissionGrants.principalId, companyMemberships.principalId),
  eq(principalPermissionGrants.permissionKey, operatorPermission),
);

/** Persistent agent authority, distinct from task/run authority enforced by the broker. */
export async function authorizeExternalBotBinding(db: Db, principal: McpPrincipal, options: {
  requireReady?: boolean; allowPaused?: boolean; provider?: "openai_dot" | "grok_bot";
} = {}) {
  const requireReady = options.requireReady ?? true;
  if (principal.grant.purpose !== "agent" || !principal.grant.scopes.includes("paperclip:agent")) {
    throw new McpOAuthError("access_denied", "Use a dedicated external-agent connection.", 403);
  }
  // Read a fresh snapshot on every call. Left joins keep binding readiness and
  // provider errors distinct from missing grant, member or agent authority.
  const [row] = await db.select({
    binding: dotAgentBindings,
    grantUserId: mcpOauthGrants.userId,
    ...operatorColumns,
    agent: {
      status: agents.status,
      lifecycleState: agents.lifecycleState,
      adapterType: agents.adapterType,
      adapterConfig: agents.adapterConfig,
    },
  }).from(dotAgentBindings)
    .leftJoin(mcpOauthGrants, and(
      eq(mcpOauthGrants.id, dotAgentBindings.grantId),
      eq(mcpOauthGrants.companyId, dotAgentBindings.companyId),
      eq(mcpOauthGrants.agentId, dotAgentBindings.agentId),
      isNull(mcpOauthGrants.revokedAt),
      or(ne(dotAgentBindings.providerKind, "grok_bot"), grokGrantAccessIsCurrent),
    ))
    .leftJoin(authUsers, eq(authUsers.id, mcpOauthGrants.userId))
    .leftJoin(companyMemberships, and(
      eq(companyMemberships.companyId, dotAgentBindings.companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, authUsers.id),
      eq(companyMemberships.status, "active"),
    ))
    .leftJoin(instanceUserRoles, operatorAdminJoin)
    .leftJoin(principalPermissionGrants, operatorGrantJoin)
    .leftJoin(agents, and(eq(agents.id, dotAgentBindings.agentId), eq(agents.companyId, dotAgentBindings.companyId)))
    .where(and(eq(dotAgentBindings.grantId, principal.grant.id),
      eq(dotAgentBindings.companyId, principal.grant.companyId), isNull(dotAgentBindings.revokedAt)));
  if (!row || (options.provider && row.binding.providerKind !== options.provider)
      || (requireReady && row.binding.status !== "ready")) throw new McpOAuthError("access_denied", "Connect this agent and complete its wake verification first.", 409);
  const { binding, agent, membership, grantUserId } = row;
  if (!await externalBotEnabled(db, binding.providerKind)) throw new McpOAuthError("access_denied", "This external provider is disabled.", 409);
  if (!membership || membership.membershipRole === "viewer" || !agent
      || agent.adapterType !== "paperclip_runner" || agent.adapterConfig.provider !== binding.providerKind
      || ["terminated", "pending_approval"].includes(agent.status)
      || (!options.allowPaused && (requireReady ? agent.status === "paused" : !canConfigureAgentConnection(agent)))) {
    throw new McpOAuthError("access_denied", "Agent connection authority is unavailable.", 409);
  }
  if (binding.providerKind === "grok_bot") {
    if (agent.adapterConfig.externalBindingId !== binding.id) throw new McpOAuthError("access_denied", "This agent connection was replaced.", 409);
    if (grantUserId === binding.operatorId) await checkOperatorPermission(db, { membership, instanceAdmin: row.instanceAdmin, grant: row.grant });
    else await authorizeExternalBotOperator(db, binding.companyId, binding.operatorId);
  }
  return binding;
}

export async function authorizeExternalBotOperator(db: Db, companyId: string, operatorId: string) {
  const [operator] = await db.select(operatorColumns).from(companyMemberships)
    .innerJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
    .leftJoin(instanceUserRoles, operatorAdminJoin)
    .leftJoin(principalPermissionGrants, operatorGrantJoin)
    .where(and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, operatorId),
      eq(companyMemberships.status, "active"),
    ));
  if (!operator || operator.membership.membershipRole === "viewer") throw new McpOAuthError("access_denied", "Sign in with permission to manage this agent.", 403);
  await checkOperatorPermission(db, operator);
}

async function checkOperatorPermission(db: Db, rows: Omit<NonNullable<RetainedAuthorizationRows["boardPermission"]>, "permissionKey">) {
  const { membership } = rows;
  const { companyId, principalId: operatorId } = membership;
  const authorization = authorizationServiceWithRetainedRows(db, { boardPermission: { ...rows, permissionKey: operatorPermission } });
  const decision = await authorization.decide({ actor: { type: "board", source: "session", userId: operatorId,
    companyIds: [companyId], memberships: [membership], isInstanceAdmin: false },
    action: operatorPermission, resource: { type: "company", companyId } });
  if (!decision.allowed) throw new McpOAuthError("access_denied", decision.explanation, 403);
}
