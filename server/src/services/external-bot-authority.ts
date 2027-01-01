import { createHash } from "node:crypto";
import { verifiedIdleGrokRoutine } from "./grok-bot/eligibility.js";
import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import {
  agents, authUsers, companies, companyMemberships, dotAgentBindings, heartbeatRuns, instanceUserRoles, mcpOauthGrants,
  grokBotRoutines, mcpOauthTokens, principalPermissionGrants, type Db,
} from "@paperclipai/db";
import type { InstanceExperimentalSettings } from "@paperclipai/shared";
import { canConfigureAgentConnection } from "../modules/agent-lifecycle/index.js";
import { inUuidArray } from "../database-id-filter.js";
import { conflict, forbidden } from "../errors.js";
import { agentVisibleToUserSql } from "./agent-privacy.js";
import type { AgentConfigurationPatch, AgentConfigurationRecord } from "../lib/agent-records.js";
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

type ExternalBotProvider = typeof dotAgentBindings.$inferSelect["providerKind"];

/** Called under the agent configuration row lock. Pending codes also own a
 * binding, before the agent has an externalBindingId. Do not strand them on a
 * provider change or restore a revoked grant through a configuration rollback. */
export async function assertExternalBotConfigurationTransition(
  tx: Db, current: AgentConfigurationRecord, patch: AgentConfigurationPatch,
) {
  const next = patch.adapterConfig ?? current.adapterConfig;
  const wasDuet = current.adapterType === "paperclip_runner" && current.adapterConfig.provider === "claude_duet";
  const willBeDuet = (patch.adapterType ?? current.adapterType) === "paperclip_runner" && next.provider === "claude_duet";
  if (!wasDuet && !willBeDuet) return;
  if (wasDuet === willBeDuet && current.adapterConfig.externalBindingId === next.externalBindingId) return;
  const [binding] = await tx.select({ id: dotAgentBindings.id, provider: dotAgentBindings.providerKind,
    grantId: dotAgentBindings.grantId }).from(dotAgentBindings).where(and(
    eq(dotAgentBindings.companyId, current.companyId), eq(dotAgentBindings.agentId, current.id), isNull(dotAgentBindings.revokedAt),
  ));
  if (binding && wasDuet !== willBeDuet) {
    throw conflict("Disconnect the current external agent before switching providers.");
  }
  const authorizedId = binding?.provider === "claude_duet" && binding.grantId ? binding.id : null;
  if (willBeDuet && (next.externalBindingId ?? null) !== authorizedId) {
    throw conflict("Use Claude Duet connection settings to connect or disconnect this agent.");
  }
}

export async function externalBotEnabled(db: Db, provider: ExternalBotProvider, queryOwner?: Pick<Db, "select">) {
  const settings = instanceSettingsService(db);
  const experimental = queryOwner
    ? await settings.getExperimentalReadOnly(queryOwner)
    : await settings.getExperimental();
  return externalBotEnabledIn(experimental, provider);
}

export function externalBotEnabledIn(experimental: InstanceExperimentalSettings, provider: ExternalBotProvider) {
  if (provider === "claude_duet") return experimental.enableClaudeDuet === true;
  return provider === "openai_dot" ? experimental.enableOpenAiDot : provider === "grok_bot" && experimental.enableGrokBot;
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
const duetGrantAuthority = and(
  eq(mcpOauthGrants.purpose, "agent"),
  eq(mcpOauthGrants.userId, dotAgentBindings.operatorId),
  sql`${mcpOauthGrants.scopes} @> '["paperclip:agent","offline_access"]'::jsonb`,
);

/** A read-only snapshot for queue recovery and board projections. Without an
 * agent list only consider bindings with queued work. Retain all operator
 * evidence in this one query so the normal permission decision needs no reads. */
export async function availableDuetBindings(db: Db, companyId?: string, agentIds?: readonly string[]) {
  const operators = await availableDuetOperators(db, companyId, agentIds);
  return new Map([...operators].map(([agentId, { bindingId }]) => [agentId, bindingId]));
}

export async function availableDuetOperators(db: Db, companyId?: string, agentIds?: readonly string[]) {
  const available = new Map<string, { bindingId: string; operatorId: string }>();
  if (agentIds?.length === 0 || !await externalBotEnabled(db, "claude_duet", db)) return available;
  const rows = await db.select({
    bindingId: dotAgentBindings.id, agentId: dotAgentBindings.agentId, ...operatorColumns,
  }).from(dotAgentBindings)
    .innerJoin(agents, and(eq(agents.id, dotAgentBindings.agentId), eq(agents.companyId, dotAgentBindings.companyId),
      agentVisibleToUserSql(dotAgentBindings.operatorId)))
    .innerJoin(mcpOauthGrants, and(
      eq(mcpOauthGrants.id, dotAgentBindings.grantId), eq(mcpOauthGrants.companyId, dotAgentBindings.companyId),
      eq(mcpOauthGrants.agentId, dotAgentBindings.agentId), isNull(mcpOauthGrants.revokedAt), duetGrantAuthority))
    .innerJoin(authUsers, eq(authUsers.id, mcpOauthGrants.userId))
    .innerJoin(companyMemberships, and(
      eq(companyMemberships.companyId, dotAgentBindings.companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, authUsers.id), eq(companyMemberships.status, "active")))
    .leftJoin(instanceUserRoles, operatorAdminJoin)
    .leftJoin(principalPermissionGrants, operatorGrantJoin)
    .where(and(
      companyId ? eq(dotAgentBindings.companyId, companyId) : undefined,
      eq(dotAgentBindings.providerKind, "claude_duet"), eq(dotAgentBindings.status, "ready"),
      isNull(dotAgentBindings.revokedAt), sql`${dotAgentBindings.readyAt} is not null`,
      agentIds ? inUuidArray(dotAgentBindings.agentId, agentIds) : sql`exists (
        select 1 from ${heartbeatRuns} where ${heartbeatRuns.companyId} = ${dotAgentBindings.companyId}
          and ${heartbeatRuns.agentId} = ${dotAgentBindings.agentId}
          and ${heartbeatRuns.status} = 'queued' and ${heartbeatRuns.startedAt} is null
      )`,
    ));
  for (const row of rows) {
    if (row.membership.membershipRole !== "viewer" && (await operatorPermissionDecision(db, row)).allowed) {
      available.set(row.agentId, { bindingId: row.bindingId, operatorId: row.membership.principalId });
    }
  }
  return available;
}

export async function readIdleGrokBindings(db: Pick<Db, "select">, checkBudget: () => void) {
  const rows = await db.select({
    bindingId: dotAgentBindings.id, generation: dotAgentBindings.generation, readyAt: dotAgentBindings.readyAt,
    grantId: mcpOauthGrants.id, agentId: agents.id, routineId: grokBotRoutines.id,
    externalBindingId: sql<string | null>`${agents.adapterConfig}->>'externalBindingId'`,
    revision: grokBotRoutines.revision, verifiedAt: grokBotRoutines.verifiedAt, lastContactAt: grokBotRoutines.lastContactAt,
    secretId: grokBotRoutines.secretId, secretVersion: grokBotRoutines.secretVersion,
    ...operatorColumns,
  }).from(dotAgentBindings)
    .innerJoin(companies, and(eq(companies.id, dotAgentBindings.companyId), eq(companies.status, "active")))
    .innerJoin(agents, and(eq(agents.id, dotAgentBindings.agentId), eq(agents.companyId, companies.id),
      eq(agents.status, "idle"), eq(agents.lifecycleState, "ready"), eq(agents.adapterType, "paperclip_runner"),
      sql`${agents.adapterConfig}->>'provider' = 'grok_bot'`))
    .innerJoin(mcpOauthGrants, and(eq(mcpOauthGrants.id, dotAgentBindings.grantId), eq(mcpOauthGrants.companyId, companies.id),
      eq(mcpOauthGrants.agentId, agents.id), eq(mcpOauthGrants.userId, dotAgentBindings.operatorId), isNull(mcpOauthGrants.revokedAt)))
    .innerJoin(authUsers, eq(authUsers.id, mcpOauthGrants.userId))
    .innerJoin(companyMemberships, and(eq(companyMemberships.companyId, companies.id), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, authUsers.id), eq(companyMemberships.status, "active")))
    .leftJoin(instanceUserRoles, operatorAdminJoin)
    .leftJoin(principalPermissionGrants, operatorGrantJoin)
    .innerJoin(grokBotRoutines, and(eq(grokBotRoutines.bindingId, dotAgentBindings.id),
      eq(grokBotRoutines.companyId, companies.id), eq(grokBotRoutines.agentId, agents.id),
      eq(grokBotRoutines.bindingGeneration, dotAgentBindings.generation), eq(grokBotRoutines.verifiedGrantId, mcpOauthGrants.id),
      isNull(grokBotRoutines.recoveryRequiredAt), isNull(grokBotRoutines.recoveryReason), verifiedIdleGrokRoutine()))
    .where(and(eq(dotAgentBindings.providerKind, "grok_bot"), eq(dotAgentBindings.status, "ready"),
      isNull(dotAgentBindings.revokedAt), isNull(dotAgentBindings.pairingCodeHash), isNull(dotAgentBindings.challengeHash)))
    .orderBy(dotAgentBindings.id).limit(1001);
  if (rows.length > 1000) throw new Error("Too many Grok bindings for wake inspection");
  const ready = new Map<string, { grantId: string; bindingId: string; generation: string }>();
  for (const row of rows) {
    checkBudget();
    if (row.externalBindingId === row.bindingId && row.membership.membershipRole !== "viewer" && row.generation > 0 && row.revision > 0
      && row.verifiedAt && row.readyAt && row.lastContactAt && (await operatorPermissionDecision(db as Db, row)).allowed) {
      ready.set(row.grantId, { grantId: row.grantId, bindingId: row.bindingId,
        generation: createHash("sha256").update(JSON.stringify(row)).digest("hex") });
    }
  }
  return ready;
}

/** Persistent agent authority, distinct from task/run authority enforced by the broker. */
export async function authorizeExternalBotBinding(db: Db, principal: McpPrincipal, options: {
  requireReady?: boolean; allowPaused?: boolean; provider?: ExternalBotProvider;
} = {}) {
  const requireReady = options.requireReady ?? true;
  if (principal.grant.purpose !== "agent" || !principal.grant.scopes.includes("paperclip:agent")) {
    throw new McpOAuthError("access_denied", "Use a dedicated external-agent connection.", 403);
  }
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
      or(ne(dotAgentBindings.providerKind, "claude_duet"), duetGrantAuthority),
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
    .leftJoin(agents, and(eq(agents.id, dotAgentBindings.agentId), eq(agents.companyId, dotAgentBindings.companyId),
      or(ne(dotAgentBindings.providerKind, "claude_duet"), agentVisibleToUserSql(dotAgentBindings.operatorId))))
    .where(and(eq(dotAgentBindings.grantId, principal.grant.id),
      eq(dotAgentBindings.companyId, principal.grant.companyId), isNull(dotAgentBindings.revokedAt)));
  if (!row || (options.provider && row.binding.providerKind !== options.provider)
      || (requireReady && row.binding.status !== "ready")) {
    throw new McpOAuthError("access_denied", row?.binding.providerKind === "claude_duet"
      ? "Ask Claude Duet to check its Paperclip connector before using task tools."
      : "Connect this agent and complete its wake verification first.", 409);
  }
  const { binding, agent, membership, grantUserId } = row;
  if (!await externalBotEnabled(db, binding.providerKind)) throw new McpOAuthError("access_denied", "This external provider is disabled.", 409);
  if (!membership || membership.membershipRole === "viewer" || !agent
      || agent.adapterType !== "paperclip_runner" || agent.adapterConfig.provider !== binding.providerKind
      || ["terminated", "pending_approval"].includes(agent.status)
      || (!options.allowPaused && (requireReady ? agent.status === "paused" : !canConfigureAgentConnection(agent)))) {
    throw new McpOAuthError("access_denied", "Agent connection authority is unavailable.", 409);
  }
  if (binding.providerKind === "claude_duet" && (grantUserId !== binding.operatorId
      || principal.grant.userId !== binding.operatorId || principal.grant.agentId !== binding.agentId
      || principal.actor.type !== "agent" || principal.actor.agentId !== binding.agentId
      || principal.actor.companyId !== binding.companyId || principal.company.id !== binding.companyId
      || !principal.grant.scopes.includes("offline_access"))) {
    throw new McpOAuthError("access_denied", "Reconnect Claude with the operator who authorized this agent.", 403);
  }
  if (binding.providerKind === "grok_bot" || binding.providerKind === "claude_duet") {
    if (agent.adapterConfig.externalBindingId !== binding.id) throw new McpOAuthError("access_denied", "This agent connection was replaced.", 409);
    if (grantUserId === binding.operatorId) await checkOperatorPermission(db, { membership, instanceAdmin: row.instanceAdmin, grant: row.grant });
    else await authorizeExternalBotOperator(db, binding.companyId, binding.operatorId);
  }
  return binding;
}

export async function authorizeGrokExecution(db: Db, binding: Pick<typeof dotAgentBindings.$inferSelect,
  "id" | "companyId" | "agentId" | "operatorId" | "grantId">) {
  const [row] = await db.select({
    status: agents.status,
    adapterType: agents.adapterType,
    adapterConfig: agents.adapterConfig,
    oauthGrantId: mcpOauthGrants.id,
    ...operatorColumns,
  }).from(agents)
    .innerJoin(companies, and(eq(companies.id, agents.companyId), eq(companies.status, "active")))
    .innerJoin(companyMemberships, and(
      eq(companyMemberships.companyId, agents.companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, binding.operatorId),
      eq(companyMemberships.status, "active"),
    ))
    .innerJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
    .leftJoin(instanceUserRoles, operatorAdminJoin)
    .leftJoin(principalPermissionGrants, operatorGrantJoin)
    .leftJoin(mcpOauthGrants, and(
      binding.grantId ? eq(mcpOauthGrants.id, binding.grantId) : sql`false`,
      eq(mcpOauthGrants.companyId, agents.companyId),
      eq(mcpOauthGrants.agentId, agents.id),
      eq(mcpOauthGrants.userId, companyMemberships.principalId),
      eq(mcpOauthGrants.purpose, "agent"),
      sql`${mcpOauthGrants.scopes} @> '["paperclip:agent"]'::jsonb`,
      grokGrantAccessIsCurrent,
      isNull(mcpOauthGrants.revokedAt),
    ))
    .where(and(eq(agents.id, binding.agentId), eq(agents.companyId, binding.companyId)));
  if (!row || row.membership.membershipRole === "viewer" || ["paused", "terminated", "pending_approval"].includes(row.status) ||
      row.adapterType !== "paperclip_runner" || row.adapterConfig.provider !== "grok_bot" ||
      row.adapterConfig.externalBindingId !== binding.id) {
    throw forbidden("Current external agent or authorizer authority is unavailable.");
  }
  if (!row.oauthGrantId) throw forbidden("External agent grant authority is unavailable.");
  await checkOperatorPermission(db, row);
}

export async function authorizeExternalBotOperator(db: Db, companyId: string, operatorId: string, agentId?: string) {
  const [operator] = await db.select(operatorColumns).from(companyMemberships)
    .innerJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
    .leftJoin(instanceUserRoles, operatorAdminJoin)
    .leftJoin(principalPermissionGrants, operatorGrantJoin)
    .where(and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, operatorId),
      agentId ? sql`exists (select 1 from ${agents} where ${agents.companyId} = ${companyId}
        and ${agents.id} = ${agentId} and ${agentVisibleToUserSql(operatorId)})` : undefined,
      eq(companyMemberships.status, "active"),
    ));
  if (!operator || operator.membership.membershipRole === "viewer") throw new McpOAuthError("access_denied", "Sign in with permission to manage this agent.", 403);
  await checkOperatorPermission(db, operator);
  return operator.membership;
}

type OperatorRows = Omit<NonNullable<RetainedAuthorizationRows["boardPermission"]>, "permissionKey">;

function operatorPermissionDecision(db: Db, rows: OperatorRows) {
  const { membership } = rows;
  const { companyId, principalId: operatorId } = membership;
  const authorization = authorizationServiceWithRetainedRows(db, { boardPermission: { ...rows, permissionKey: operatorPermission } });
  return authorization.decide({ actor: { type: "board", source: "session", userId: operatorId,
    companyIds: [companyId], memberships: [membership], isInstanceAdmin: false },
    action: operatorPermission, resource: { type: "company", companyId } });
}

async function checkOperatorPermission(db: Db, rows: OperatorRows) {
  const decision = await operatorPermissionDecision(db, rows);
  if (!decision.allowed) throw new McpOAuthError("access_denied", decision.explanation, 403);
}
