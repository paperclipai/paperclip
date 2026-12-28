import { dashboardConversationCondition, dashboardConversationConditionForBoard, dashboardConversationReadable } from "./responsibility-privacy.js";
import { isCloudSupportSession } from "./cloud-support-session.js";
import {
  readOncePerAuthorizationCheck,
  readOncePerRequest,
  readSeededActorAgent,
  readSeededActorRunPolicy,
  readSeededActorRunRow,
  safeTeamUuidSql,
} from "./authorization-read-scope.js";
import {
  readCachedActiveMembership,
  readCachedInstanceAdmin,
  readCachedPermissionGrant,
} from "./membership-read-cache.js";
import { and, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { inUuidArray } from "../database-id-filter.js";
import { preparedStatement, preparedStatements } from "./prepared-statements.js";
import { agentInteractionDenial, type AgentInteractionDenial, type AgentInteractionOperation } from "./agent-interaction-policy.js";
import { currentPluginInteractionOrigin } from "./plugin-interaction-context.js";
import { humanDirectedRunIssueSql, withHumanDirectedWork } from "./human-directed-work.js";
import { hasOwnerChatInstructionAuthority } from "./owner-chat-instruction-authority.js";
import { canonicalExecutionUuid } from "./execution-identity.js";
import {
  agents,
  approvals,
  issueApprovals,
  authUsers,
  channelAccessMembers,
  channels,
  companyMemberships,
  chatConversations,
  chatDeliveries,
  chatIdentityLinks,
  recordDatabasePermissions,
  recordDatabases,
  heartbeatRuns,
  executionWorkspaces,
  instanceUserRoles,
  issueComments,
  issueAccessGrants,
  issues,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
  teamMembers,
  teams,
  userInboxAgentPolicies,
} from "@paperclipai/db";
import type {
  AgentApiKeyScope,
  InboxAgentPolicyMode,
  PermissionKey,
  PrincipalType,
  SkillTestAgentKeyScope,
  TaskBridgeAgentKeyScope,
} from "@paperclipai/shared";
import {
  LOW_TRUST_REVIEW_PRESET,
  extractAgentMentionIds,
  trustPresetSchema,
  lowTrustBoundarySchema,
  lowTrustReviewPresetPolicySchema,
  type LowTrustBoundary,
  type SourceTrustMetadata,
} from "@paperclipai/shared";
import {
  LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH,
  isAgentLowTrustPreset,
  isIssueWithinLowTrustBoundary,
  loadTeamDerivedLowTrustBoundary,
  resolveCoreTrustPreset,
  type TrustPresetResolution,
} from "./trust-preset-resolver.js";
import { resolveAgentTrustForRecords } from "./records/trust-policy.js";
import { logger } from "../middleware/logger.js";
import { hasExplicitTaskAssignDenial, normalizeAgentPermissions } from "../lib/agent-permissions.js";
import { grantsForHumanRole, normalizeHumanRole } from "./company-member-roles.js";
import { isRunPhaseActive, measureRunPhase, type ExecutionPhase } from "./execution-preparation-timing.js";

function measureWorkspaceAuthorization<T>(phase: Extract<ExecutionPhase, `authorization.${string}`>, work: () => T | Promise<T>): T | Promise<T> {
  return isRunPhaseActive("workspace.access.task_authorization") || isRunPhaseActive("workspace.access.authorization")
    ? measureRunPhase(phase, work) : work();
}
import {
  CONNECTION_MANAGEMENT_PERMISSIONS, isConnectionManagementAction,
  type ConnectionManagementAction, type ConnectionManagementResource,
} from "./connection-management-policy.js";
import {
  AGENT_HOST_COMMAND_GRANT_KEY,
  AGENT_HOST_COMMAND_GRANT_SCOPE_FLAG,
  agentHostCommandGrantApplies,
  hostCommandGrantInstanceAdminCheck,
} from "./agent-host-command-grant.js";

export type AuthorizationActor =
  {
    type: "board" | "agent" | "none";
    userId?: string | null;
    sessionId?: string | null;
    companyIds?: string[];
    memberships?: Array<{ companyId: string; membershipRole?: string | null; status?: string }>;
    onBehalfOfMemberships?: Array<{ companyId: string; membershipRole?: string | null; status?: string }>;
    isInstanceAdmin?: boolean;
    ignoreInstanceAdmin?: boolean;
    agentId?: string | null;
    companyId?: string | null;
    keyId?: string | null;
    keyScope?: AgentApiKeyScope | null;
    runId?: string | null;
    onBehalfOfUserId?: string | null;
    /** A Paperclip support session in a customer's workspace. */
    supportSession?: boolean;
    /** Pinned, server-derived external authorizer; never an agent-selected principal. */
    authorizingUserId?: string | null;
    source?:
      | "local_implicit"
      | "session"
      | "board_key"
      | "agent_key"
      | "agent_jwt"
      | "mcp_oauth"
      | "cloud_tenant"
      | "cloud_control"
      | "none";
  };

export type AuthorizationAction =
  | PermissionKey
  | ConnectionManagementAction
  | "agent_config:read"
  | "agent_config:update"
  | "agent_instructions:update"
  | "skill_config:update"
  | "agent:read"
  | "attention:route"
  | "company:archive"
  | "company:delete"
  | "agent:wake"
  | "company_scope:read"
  | "decision_queue:manage"
  | "decision_queue:read"
  | "decision_triage:manage"
  | "goal:read"
  | "goal:manage"
  | "issue:comment"
  | "issue:mutate"
  | "issue:read"
  | "project:read"
  | "project:write_workspace"
  | "runtime:manage"
  | "runtime:confirm_owner_stop"
  | "secrets:read"
  | "secrets:propose";

export type AuthorizationResource =
  | ConnectionManagementResource
  | { type: "company"; companyId: string }
  | { type: "agent"; companyId: string; agentId?: string | null }
  | { type: "project"; companyId: string; projectId?: string | null }
  | {
      type: "issue";
      companyId: string;
      issueId?: string | null;
      projectId?: string | null;
      parentIssueId?: string | null;
      assigneeAgentId?: string | null;
      assigneeUserId?: string | null;
      originKind?: string | null;
      originId?: string | null;
      responsibleUserId?: string | null;
      status?: string | null;
    };

export type AuthorizationDecision = {
  allowed: boolean;
  action: AuthorizationAction;
  explanation: string;
  inboxPolicyMode?: InboxAgentPolicyMode | "grant_override";
  code?: "RESPONSIBLE_USER_UNAUTHORIZED" | "RESPONSIBLE_USER_UNAVAILABLE" | "agent_interaction_denied";
  interactionDenial?: AgentInteractionDenial;
  reason:
    | "allow_low_trust_boundary"
    | "allow_local_board"
    | "allow_instance_admin"
    | "allow_explicit_grant"
    | "allow_role_default"
    | "allow_user_inbox_policy"
    | "allow_direct_change"
    | "allow_consented_change"
    | "allow_host_command_grant"
    | "allow_legacy_agent_creator"
    | "allow_issue_mention_grant"
    | "allow_direct_parent_report"
    | "allow_visible_issue_write"
    | "allow_self"
    | "allow_company_agent"
    | "allow_company_member"
    | "allow_simple_company_member"
    | "allow_manager_chain"
    | "inbox_target_user_unresolved"
    | "inbox_management_disabled"
    | "inbox_agent_not_allowed"
    | "deny_unauthenticated"
    | "deny_company_boundary"
    | "deny_missing_membership"
    | "deny_missing_grant"
    | "deny_missing_consent"
    | "deny_no_grant"
    | "deny_policy_restricted"
    | "deny_agent_interaction"
    | "deny_low_trust_boundary"
    | "deny_issue_private"
    | "deny_dashboard_conversation_private"
    | "deny_project_private"
    | "deny_scope"
    | "deny_unsupported_action";
  grant?: {
    principalType: PrincipalType;
    principalId: string;
    permissionKey: PermissionKey;
    scope: Record<string, unknown> | null;
  };
};

type PrincipalGrantDecision = AuthorizationDecision & {
  grant?: NonNullable<AuthorizationDecision["grant"]>;
};

function companyIdForResource(resource: AuthorizationResource) {
  return resource.companyId;
}

function plainAuthorizationActionPhrase(action: AuthorizationAction): string {
  switch (action) {
    case "tasks:assign": return "assign this task";
    case "issue:mutate": return "change this task";
    case "issue:comment": return "comment on this task";
    case "issue:read": return "view this task";
    case "agent_config:read": return "view this agent's settings";
    case "agent_config:update": return "change this agent's settings";
    case "agent_instructions:update": return "change this agent's instructions";
    case "skill_config:update": return "change skills";
    case "secrets:read": return "read secrets";
    case "secrets:propose": return "propose secrets";
    case "project:read": return "view this project";
    case "project:write_workspace": return "change this project's workspace";
    case "goal:read": return "view goals";
    case "goal:manage": return "change goals";
    default: return "do this";
  }
}

const lowerFirst = (text: string) => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;

type AuthorizationDenialReason = Exclude<AuthorizationDecision["reason"], `allow_${string}`>;

const PLAIN_DELEGATED_USER_DENIALS: Record<AuthorizationDenialReason, (subject: string, action: string) => string> = {
  deny_missing_membership: (subject) => `${subject} is no longer an active member of this company.`,
  deny_company_boundary: (subject) => `${subject} cannot act in this company.`,
  deny_unauthenticated: (subject) => `Paperclip could not confirm who ${lowerFirst(subject)} is.`,
  deny_missing_grant: (subject, action) => `${subject} does not have permission to ${action}.`,
  deny_no_grant: (subject, action) => `${subject} does not have permission to ${action}.`,
  deny_scope: (subject, action) => `${subject} does not have permission to ${action}.`,
  deny_unsupported_action: (subject, action) => `${subject} does not have permission to ${action}.`,
  deny_missing_consent: (subject) => `${subject} can propose this change, but it needs approval before it is applied.`,
  deny_policy_restricted: (subject, action) => `This company's access policy does not let ${lowerFirst(subject)} ${action}.`,
  deny_low_trust_boundary: (subject, action) => `This company's limits for this agent do not let ${lowerFirst(subject)} ${action}.`,
  deny_agent_interaction: (_subject, action) => `Agents are not allowed to ${action} in this company; a person who manages permissions can change this.`,
  deny_issue_private: (subject) => `${subject} cannot see this private task.`,
  deny_dashboard_conversation_private: (subject) => `${subject} cannot see this personal dashboard conversation.`,
  deny_project_private: (subject) => `${subject} cannot see this private project.`,
  inbox_target_user_unresolved: () => "Paperclip could not tell whose inbox this is.",
  inbox_management_disabled: () => "This person has turned off agent management of their inbox.",
  inbox_agent_not_allowed: () => "This agent is not on the list of agents this person allows to manage their inbox.",
};

export function plainDelegatedUserDenial(subject: string, decision: Pick<AuthorizationDecision, "reason">, action: AuthorizationAction): string {
  const phrase = plainAuthorizationActionPhrase(action);
  const explain = decision.reason.startsWith("allow_") ? null : PLAIN_DELEGATED_USER_DENIALS[decision.reason as AuthorizationDenialReason];
  return explain ? explain(subject, phrase) : `${subject} does not have permission to ${phrase}.`;
}

function permissionForAction(action: AuthorizationAction): PermissionKey | null {
  if (isConnectionManagementAction(action)) return CONNECTION_MANAGEMENT_PERMISSIONS[action];
  if (action === "project:write_workspace") return "tasks:assign";
  if (action === "agent_config:read" || action === "agent_config:update" || action === "agent_instructions:update" || action === "skill_config:update") {
    return null;
  }
  if (
    action === "attention:route" ||
    action === "company:archive" ||
    action === "company:delete" ||
    action === "agent:read" ||
    action === "agent:wake" ||
    action === "company_scope:read" ||
    action === "decision_queue:manage" ||
    action === "decision_queue:read" ||
    action === "decision_triage:manage" ||
    action === "goal:read" ||
    action === "goal:manage" ||
    action === "issue:read" ||
    action === "project:read" ||
    action === "runtime:manage" ||
    action === "runtime:confirm_owner_stop" ||
    action === "secrets:read" ||
    action === "secrets:propose"
  ) {
    return null;
  }
  if (action === "issue:comment" || action === "issue:mutate") return null;
  return action;
}

function canCreateAgentsLegacy(agent: { role: string; permissions: unknown }) {
  // An explicit canCreateAgents value is the saved access policy, including
  // for CEOs: the board can turn hiring off on any agent's permissions page,
  // and the CEO title must not override that denial. The CEO role only fills
  // in hiring authority for rows that never saved an explicit value. Raw rows
  // may predate permission normalization; apply the same defaults the agent
  // service applies on read so enforcement matches what the API reports.
  return normalizeAgentPermissions(agent.permissions, { role: agent.role }).canCreateAgents;
}

function scopeValueList(value: unknown): string[] {
  if (typeof value === "string" && value.trim()) return [value.trim()];
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim());
}

function prefixedScopeValues(grantScope: Record<string, unknown>, prefix: string) {
  return scopeValueList(grantScope.allow)
    .filter((rule) => rule.startsWith(prefix))
    .map((rule) => rule.slice(prefix.length))
    .filter((value) => value.length > 0);
}

function scopeValuesForKeys(grantScope: Record<string, unknown>, keys: string[]) {
  return keys.flatMap((key) => scopeValueList(grantScope[key]));
}

function scopeIncludesId(ids: string[], id: string | null | undefined) {
  return Boolean(id && ids.includes(id));
}

function isSimpleAssignableAgentStatus(status: string | null | undefined) {
  return status !== "pending_approval" && status !== "terminated";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectIsEmpty(value: Record<string, unknown>) {
  return Object.keys(value).length === 0;
}

function readPolicyObject(container: unknown, key: string): Record<string, unknown> | null {
  if (!isPlainRecord(container)) return null;
  const value = container[key];
  return isPlainRecord(value) ? value : null;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

type AssignmentPolicyEffect =
  | { kind: "none" }
  | { kind: "restricted"; explanation: string }
  | { kind: "blocked"; explanation: string }
  | { kind: "unknown"; explanation: string };

type AgentHierarchyRow = { id: string; reportsTo: string | null };
type LowTrustBoundaryWithCompany = LowTrustBoundary & { companyId: string };
type AgentAuthorizationRow = {
  id: string;
  companyId: string;
  role: string;
  status: string;
  reportsTo: string | null;
  permissions: Record<string, unknown> | null | undefined;
};
type ProjectAuthorizationRow = {
  id: string;
  companyId: string;
  executionWorkspacePolicy: unknown;
};
type IssueAuthorizationRow = {
  id: string;
  companyId: string;
  projectId?: string | null;
  parentId: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  createdByAgentId?: string | null;
  conversationAgentId: string | null;
  conversationUserId: string | null;
  checkoutRunId: string | null;
  executionRunId?: string | null;
  status: string;
  executionPolicy: unknown;
  sourceTrust?: SourceTrustMetadata | null;
  originKind: string | null;
  originId: string | null;
};

export function evaluateAuthorizationPolicyForAssignment(
  policy: Record<string, unknown> | null | undefined,
  label: string,
): AssignmentPolicyEffect {
  if (!policy || objectIsEmpty(policy)) return { kind: "none" };

  const agentVisibility = readPolicyObject(policy, "agentVisibility");
  const assignmentPolicy = readPolicyObject(policy, "assignmentPolicy");
  const protectedAgent = readPolicyObject(policy, "protectedAgent");
  // Core containment policy is understood independently of assignment policy.
  // Recognizing it must not hide malformed values or unknown extension rules.
  const trustSections = [
    ["trustPreset", trustPresetSchema],
    ["trustBoundary", lowTrustBoundarySchema],
    ["reviewPreset", lowTrustReviewPresetPolicySchema],
  ] as const;
  const hasTrustPolicy = trustSections.some(([key]) => policy[key] !== undefined);
  const hasInvalidTrustPolicy = trustSections.some(([key, schema]) =>
    policy[key] !== undefined && !schema.safeParse(policy[key]).success,
  );
  const knownTopLevelKeys = new Set([
    "agentVisibility",
    "assignmentPolicy",
    "protectedAgent",
    "managedBy",
    ...trustSections.map(([key]) => key),
  ]);
  const hasUnknownTopLevelKey = Object.keys(policy).some((key) => !knownTopLevelKeys.has(key));
  const hasKnownPolicySection = Boolean(agentVisibility || assignmentPolicy || protectedAgent || hasTrustPolicy);
  if (hasUnknownTopLevelKey || hasInvalidTrustPolicy || !hasKnownPolicySection) {
    return {
      kind: "unknown",
      explanation: `${label} has authorization policy data that core cannot evaluate for task assignment.`,
    };
  }

  const visibilityMode = readString(agentVisibility?.mode);
  if (visibilityMode && visibilityMode !== "discoverable" && visibilityMode !== "private") {
    return {
      kind: "unknown",
      explanation: `${label} has an unsupported agent visibility policy mode.`,
    };
  }

  const assignmentMode = readString(assignmentPolicy?.mode);
  if (assignmentMode && assignmentMode !== "company_default" && assignmentMode !== "protected") {
    return {
      kind: "unknown",
      explanation: `${label} has an unsupported assignment policy mode.`,
    };
  }

  // `requiresApproval` and `protectedAgentRequiresApproval` are legacy aliases.
  // They never had an approval workflow behind them, so preserve their hard-block
  // behavior without continuing to promise an approval step that does not exist.
  const blockAssignment =
    readBoolean(protectedAgent?.blockAssignment) === true ||
    readBoolean(protectedAgent?.requiresApproval) === true ||
    readBoolean(assignmentPolicy?.protectedAgentRequiresApproval) === true;
  if (blockAssignment) {
    return {
      kind: "blocked",
      explanation:
        `${label} assignment is blocked by protected-agent policy. ` +
        "A company administrator can remove the assignment block, then retry.",
    };
  }

  if (
    visibilityMode === "private" ||
    readBoolean(agentVisibility?.hiddenFromDefaultDirectory) === true
  ) {
    return {
      kind: "restricted",
      explanation: `${label} is private and cannot use simple company-wide task assignment.`,
    };
  }

  if (assignmentMode === "protected") {
    return {
      kind: "restricted",
      explanation: `${label} is protected and requires an explicit assignment grant.`,
    };
  }

  return { kind: "none" };
}

function agentIsInSubtree(
  agentsById: Map<string, AgentHierarchyRow>,
  rootAgentId: string,
  targetAgentId: string,
) {
  if (rootAgentId === targetAgentId) return true;

  let cursor: string | null = targetAgentId;
  for (let depth = 0; cursor && depth < 50; depth += 1) {
    const current = agentsById.get(cursor);
    if (!current) return false;
    if (current.reportsTo === rootAgentId) return true;
    cursor = current.reportsTo;
  }
  return false;
}

async function loadCompanyAgentHierarchy(db: Db | DbTransaction, companyId: string) {
  const rows = await db
    .select({ id: agents.id, reportsTo: agents.reportsTo })
    .from(agents)
    .where(eq(agents.companyId, companyId));
  return new Map(rows.map((agent) => [agent.id, agent]));
}

async function isAgentInSubtree(
  db: Db | DbTransaction,
  companyId: string,
  rootAgentId: string,
  targetAgentId: string,
) {
  return agentIsInSubtree(
    await loadCompanyAgentHierarchy(db, companyId),
    rootAgentId,
    targetAgentId,
  );
}

async function scopeAllows(
  db: Db | DbTransaction,
  companyId: string,
  grantScope: Record<string, unknown> | null,
  requestedScope: Record<string, unknown> | null | undefined,
  options: { requireStructuredScope?: boolean } = {},
) {
  if (!grantScope || Object.keys(grantScope).length === 0) return !options.requireStructuredScope;
  if (!requestedScope) return false;

  const targetAssigneeAgentId =
    typeof requestedScope.assigneeAgentId === "string"
      ? requestedScope.assigneeAgentId
      : typeof requestedScope.targetAgentId === "string"
        ? requestedScope.targetAgentId
        : null;
  const requestedProjectId = typeof requestedScope.projectId === "string" ? requestedScope.projectId : null;
  const requestedUserId = typeof requestedScope.userId === "string" ? requestedScope.userId : null;
  let constrained = false;

  for (const key of ["connection", "profile", "gateway", "provider", "purpose", "operation"] as const) {
    const idKey = ["connection", "profile", "gateway"].includes(key) ? `${key}Id` : key;
    const values = scopeValuesForKeys(grantScope, [idKey, `${idKey}s`]);
    if (values.length === 0) {
      if (Object.hasOwn(grantScope, idKey) || Object.hasOwn(grantScope, `${idKey}s`)) return false;
      continue;
    }
    constrained = true;
    const requested = requestedScope[idKey];
    if (!scopeIncludesId(values, typeof requested === "string" ? requested : null)) return false;
  }

  const projectIds = [
    ...scopeValueList(grantScope.projectId),
    ...scopeValueList(grantScope.projectIds),
    ...prefixedScopeValues(grantScope, "project:"),
  ];
  if (projectIds.length > 0) {
    constrained = true;
    if (!scopeIncludesId(projectIds, requestedProjectId)) return false;
  }

  const targetAgentIds = [
    ...scopeValuesForKeys(grantScope, [
      "agentId",
      "agentIds",
      "assigneeAgentId",
      "assigneeAgentIds",
      "targetAgentId",
      "targetAgentIds",
    ]),
    ...prefixedScopeValues(grantScope, "agent:"),
  ];
  if (targetAgentIds.length > 0) {
    constrained = true;
    if (!scopeIncludesId(targetAgentIds, targetAssigneeAgentId)) return false;
  }

  const targetUserIds = scopeValuesForKeys(grantScope, ["userId", "userIds"]);
  if (targetUserIds.length > 0) {
    constrained = true;
    if (!scopeIncludesId(targetUserIds, requestedUserId)) return false;
  }

  const subtreeRootAgentIds = [
    ...scopeValuesForKeys(grantScope, [
      "managerAgentId",
      "managerAgentIds",
      "managedSubtreeAgentId",
      "managedSubtreeAgentIds",
      "subtreeAgentId",
      "subtreeAgentIds",
      "subtreeRootAgentId",
      "subtreeRootAgentIds",
    ]),
    ...prefixedScopeValues(grantScope, "subtree:"),
  ];
  if (subtreeRootAgentIds.length > 0) {
    constrained = true;
    if (!targetAssigneeAgentId) return false;
    const agentsById = await loadCompanyAgentHierarchy(db, companyId);
    let matchesSubtree = false;
    for (const rootAgentId of subtreeRootAgentIds) {
      if (agentIsInSubtree(agentsById, rootAgentId, targetAssigneeAgentId)) {
        matchesSubtree = true;
        break;
      }
    }
    if (!matchesSubtree) return false;
  }

  // Unknown metadata keys do not constrain the grant. Recognized constraints
  // return false above when they fail to match the requested assignment scope.
  return !constrained ? true : constrained;
}

function allow(input: Omit<AuthorizationDecision, "allowed">): AuthorizationDecision {
  return { ...input, allowed: true };
}

function deny(input: Omit<AuthorizationDecision, "allowed">): AuthorizationDecision {
  return { ...input, allowed: false };
}

type ResponsibleUserSnapshot = {
  userId: string;
  companyId: string;
  userExists: boolean;
  activeMembership: { companyId: string; membershipRole?: string | null; status?: string } | null;
};

type ResponsibleUserActorWithMemo = AuthorizationActor & {
  __responsibleUserSnapshotMemo?: Map<string, Promise<ResponsibleUserSnapshot>>;
};

const responsibleUserSnapshotCache = new Map<
  string,
  { expiresAt: number; promise: Promise<ResponsibleUserSnapshot> }
>();

export type IssuePrivacyRow = {
  id: string;
  companyId: string;
  visibility: string;
  privacyRootIssueId: string | null;
  responsibleUserId: string | null;
  createdByUserId: string | null;
  assigneeUserId: string | null;
  assigneeAgentId: string | null;
  projectId?: string | null;
};

export type ProjectPrivacyRow = {
  id: string;
  companyId: string;
  visibility: string;
};

export function issuePrivacyMode(): "off" | "shadow" | "enforce" {
  const mode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE?.trim().toLowerCase();
  if (mode === "off" || mode === "shadow") return mode;
  return "enforce";
}

function issuePrivacyPrincipal(actor: AuthorizationActor) {
  if (actor.type === "board" && actor.userId) return { type: "user" as const, id: actor.userId };
  if (actor.type === "agent" && actor.agentId) return { type: "agent" as const, id: actor.agentId };
  return null;
}

type PrivacyPrincipalIdValue = ReturnType<typeof sql.placeholder> | string | typeof heartbeatRuns.responsibleUserId | SQL;
type PrivacyPrincipalSpec = { type: "user" | "agent"; id: PrivacyPrincipalIdValue };
type SingleActorPrivacyShape = "none" | "user" | "agent:0" | "agent:1" | "agent:2";

function privacyUuidExpr(value: PrivacyPrincipalIdValue): SQL {
  return typeof value === "string" ? sql`${value}` : sql`${value}::uuid`;
}

function privacyTextExpr(value: PrivacyPrincipalIdValue): SQL {
  return typeof value === "string" ? sql`${value}` : sql`${value}::text`;
}

function singleActorPrivacyBinding(actor: AuthorizationActor): {
  shape: SingleActorPrivacyShape;
  params: Record<string, string>;
} {
  const principal = issuePrivacyPrincipal(actor);
  if (!principal) {
    return { shape: "none", params: {} };
  }
  if (principal.type === "user") {
    return { shape: "user", params: { principalId: principal.id } };
  }
  const userIds = [
    ...new Set([actor.onBehalfOfUserId, actor.authorizingUserId].filter((id): id is string => !!id)),
  ];
  if (userIds.length === 0) {
    return { shape: "agent:0", params: { principalId: principal.id } };
  }
  if (userIds.length === 1) {
    return { shape: "agent:1", params: { principalId: principal.id, userId0: userIds[0]! } };
  }
  return {
    shape: "agent:2",
    params: { principalId: principal.id, userId0: userIds[0]!, userId1: userIds[1]! },
  };
}

function projectPrivacyPrincipalConditionForPrincipal(principal: PrivacyPrincipalSpec | null): SQL<boolean> {
  return sql<boolean>`(${projects.visibility} = 'open' or ${principal ? sql`(
    exists (
      select 1 from ${projectAccessMembers} m where m.company_id = "projects"."company_id"
        and m.project_id = "projects"."id" and m.subject_type = ${principal.type}
        and m.subject_id = ${privacyTextExpr(principal.id)})
    or (
      "projects"."owner_team_id" is not null
      and exists (
        select 1 from ${teamMembers} tm
        join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
        where tm.company_id = "projects"."company_id"
          and tm.team_id = "projects"."owner_team_id"
          and tm.subject_type = ${principal.type}
          and tm.subject_id = ${privacyTextExpr(principal.id)}
          and t.archived_at is null)
    )
    or exists (
      select 1 from ${projectAccessMembers} m
      join ${teamMembers} tm on tm.company_id = m.company_id and tm.team_id = ${safeTeamUuidSql(sql`m.subject_id`)}
      join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
      where m.company_id = "projects"."company_id"
        and m.project_id = "projects"."id"
        and m.subject_type = 'team'
        and tm.subject_type = ${principal.type}
        and tm.subject_id = ${privacyTextExpr(principal.id)}
        and t.archived_at is null)
  )` : sql`false`})`;
}

function projectPrivacyPrincipalCondition(actor: AuthorizationActor): SQL<boolean> {
  return projectPrivacyPrincipalConditionForPrincipal(issuePrivacyPrincipal(actor));
}

function projectPrivacyConditionForShape(shape: SingleActorPrivacyShape): SQL<boolean> {
  if (shape === "none") return projectPrivacyPrincipalConditionForPrincipal(null);
  if (shape === "user") {
    return projectPrivacyPrincipalConditionForPrincipal({ type: "user", id: sql.placeholder("principalId") });
  }
  let condition = projectPrivacyPrincipalConditionForPrincipal({ type: "agent", id: sql.placeholder("principalId") });
  const userCount = shape === "agent:2" ? 2 : shape === "agent:1" ? 1 : 0;
  for (let index = 0; index < userCount; index += 1) {
    const userPlaceholder = sql.placeholder(`userId${index}`);
    condition = sql<boolean>`(${condition}
      and ${projectPrivacyPrincipalConditionForPrincipal({ type: "user", id: userPlaceholder })}
      and exists (select 1 from ${companyMemberships} m where m.company_id = "projects"."company_id"
        and m.principal_type = 'user' and m.principal_id = ${privacyTextExpr(userPlaceholder)} and m.status = 'active'))`;
  }
  return condition;
}

function projectPrivacyCondition(actor: AuthorizationActor): SQL<boolean> {
  const own = projectPrivacyPrincipalCondition(actor);
  const userIds = actor.type === "agent"
    ? [...new Set([actor.onBehalfOfUserId, actor.authorizingUserId].filter((id): id is string => !!id))] : [];
  return userIds.reduce((condition, userId) => sql<boolean>`(${condition}
    and ${projectPrivacyPrincipalCondition({ type: "board", userId, ignoreInstanceAdmin: true })}
    and exists (select 1 from ${companyMemberships} m where m.company_id = ${projects.companyId}
      and m.principal_type = 'user' and m.principal_id = ${userId} and m.status = 'active'))`, own);
}
export async function canActorReadProjectPrivacy(db: Db | DbTransaction, actor: AuthorizationActor, project: ProjectPrivacyRow) {
  if (supportsPreparedStatements(db)) {
    const { shape, params } = singleActorPrivacyBinding(actor);
    return authorizationCanReadProjectPrivacyStatement(db, shape)
      .execute({ ...params, projectId: project.id, companyId: project.companyId })
      .then(rows => rows.length > 0);
  }
  return db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, project.id), eq(projects.companyId, project.companyId), projectPrivacyCondition(actor)))
    .limit(1).then(rows => rows.length > 0);
}

function implicitIssueOwnerCondition(
  columns: {
    responsibleUserId: SQL;
    createdByUserId: SQL;
    assigneeUserId: SQL;
    assigneeAgentId: SQL;
  },
  principal: PrivacyPrincipalSpec | null,
): SQL<boolean> {
  if (!principal) return sql<boolean>`false`;
  const match = principal.type === "agent"
    ? sql`${columns.assigneeAgentId} = ${privacyUuidExpr(principal.id)}`
    : sql`(${columns.responsibleUserId} = ${privacyTextExpr(principal.id)} or ${columns.createdByUserId} = ${privacyTextExpr(principal.id)} or ${columns.assigneeUserId} = ${privacyTextExpr(principal.id)})`;
  return sql<boolean>`coalesce(${match}, false)`;
}

function issuePrivacyPrincipalConditionForPrincipal(
  principal: PrivacyPrincipalSpec | null,
  options: { joinedProject?: boolean } = {},
): SQL<boolean> {
  const implicit = implicitIssueOwnerCondition({
    responsibleUserId: sql`n.responsible_user_id`,
    createdByUserId: sql`n.created_by_user_id`,
    assigneeUserId: sql`n.assignee_user_id`,
    assigneeAgentId: sql`n.assignee_agent_id`,
  }, principal);
  const grant = principal ? sql`(exists (
    select 1 from ${issueAccessGrants} g where g.issue_id = n.id
      and g.subject_type = ${principal.type} and g.subject_id = ${privacyTextExpr(principal.id)}
      and g.revoked_at is null
  ) or exists (
    select 1 from ${issueAccessGrants} g
    join ${teamMembers} tm on tm.company_id = n.company_id and tm.team_id = ${safeTeamUuidSql(sql`g.subject_id`)}
    join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
    where g.issue_id = n.id
      and g.subject_type = 'team'
      and g.revoked_at is null
      and tm.subject_type = ${principal.type}
      and tm.subject_id = ${privacyTextExpr(principal.id)}
      and t.archived_at is null
  ))` : sql`false`;
  const projectMember = principal ? sql`exists (
    select 1 from ${projects} p
    where p.id = n.project_id and p.company_id = n.company_id and p.visibility = 'private'
      and (
        exists (
          select 1 from ${projectAccessMembers} m
          where m.company_id = p.company_id and m.project_id = p.id
            and m.subject_type = ${principal.type} and m.subject_id = ${privacyTextExpr(principal.id)}
        )
        or (
          p.owner_team_id is not null
          and exists (
            select 1 from ${teamMembers} tm
            join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
            where tm.company_id = p.company_id
              and tm.team_id = p.owner_team_id
              and tm.subject_type = ${principal.type}
              and tm.subject_id = ${privacyTextExpr(principal.id)}
              and t.archived_at is null
          )
        )
        or exists (
          select 1 from ${projectAccessMembers} m
          join ${teamMembers} tm on tm.company_id = m.company_id and tm.team_id = ${safeTeamUuidSql(sql`m.subject_id`)}
          join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
          where m.company_id = p.company_id
            and m.project_id = p.id
            and m.subject_type = 'team'
            and tm.subject_type = ${principal.type}
            and tm.subject_id = ${privacyTextExpr(principal.id)}
            and t.archived_at is null
        )
      )
  )` : sql`false`;
  const issueChannelMember = principal ? sql`exists (
    select 1 from ${channels} ch
    where ch.id = ${issues.channelId} and ch.company_id = ${issues.companyId} and ch.visibility = 'private'
      and (
        ${principal.type === "agent" ? sql`ch.created_by_agent_id = ${privacyUuidExpr(principal.id)}` : sql`ch.created_by_user_id = ${privacyTextExpr(principal.id)}`}
        or exists (
          select 1 from ${channelAccessMembers} cm
          where cm.channel_id = ch.id and cm.subject_type = ${principal.type} and cm.subject_id = ${privacyTextExpr(principal.id)}
        )
        or (
          ch.owner_team_id is not null
          and exists (
            select 1 from ${teamMembers} tm
            join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
            where tm.company_id = ch.company_id
              and tm.team_id = ch.owner_team_id
              and tm.subject_type = ${principal.type}
              and tm.subject_id = ${privacyTextExpr(principal.id)}
              and t.archived_at is null
          )
        )
        or exists (
          select 1 from ${channelAccessMembers} cm
          join ${teamMembers} tm on tm.company_id = cm.company_id and tm.team_id = ${safeTeamUuidSql(sql`cm.subject_id`)}
          join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
          where cm.channel_id = ch.id
            and cm.subject_type = 'team'
            and tm.subject_type = ${principal.type}
            and tm.subject_id = ${privacyTextExpr(principal.id)}
            and t.archived_at is null
        )
      )
  )` : sql`false`;
  const channelPrivacyGate = sql<boolean>`(${issues.channelId} is null or not exists (
    select 1 from ${channels} ch
    where ch.id = ${issues.channelId} and ch.company_id = ${issues.companyId} and ch.visibility = 'private'
  ) or ${issueChannelMember})`;
  const directImplicit = implicitIssueOwnerCondition({
    responsibleUserId: sql`${issues.responsibleUserId}`,
    createdByUserId: sql`${issues.createdByUserId}`,
    assigneeUserId: sql`${issues.assigneeUserId}`,
    assigneeAgentId: sql`${issues.assigneeAgentId}`,
  }, principal);
  const notPrivateProject = options.joinedProject
    ? sql<boolean>`(${issues.projectId} is null or ${projects.id} is null or ${projects.companyId} <> ${issues.companyId} or ${projects.visibility} <> 'private')`
    : sql<boolean>`(${issues.projectId} is null or not exists (
      select 1 from ${projects} pp
      where pp.id = ${issues.projectId} and pp.company_id = ${issues.companyId} and pp.visibility = 'private'
    ))`;
  const openUnrestricted = sql<boolean>`coalesce(${issues.visibility} = 'open'
    and ${issues.privacyParentIssueId} is null
    and ${notPrivateProject}, false)`;
  return sql<boolean>`coalesce(${channelPrivacyGate} and (${openUnrestricted} or ${directImplicit} or exists (
    with recursive privacy_ancestors as (
      select p.id, p.company_id, p.privacy_parent_issue_id, p.visibility, p.project_id,
        p.responsible_user_id, p.created_by_user_id, p.assignee_user_id, p.assignee_agent_id
      from issues p where p.id = "issues"."id" and p.company_id = "issues"."company_id"
      union
      (select p.id, p.company_id, p.privacy_parent_issue_id, p.visibility, p.project_id,
        p.responsible_user_id, p.created_by_user_id, p.assignee_user_id, p.assignee_agent_id
      from privacy_ancestors c
      cross join lateral (
        select p.id, p.company_id, p.privacy_parent_issue_id, p.visibility, p.project_id,
          p.responsible_user_id, p.created_by_user_id, p.assignee_user_id, p.assignee_agent_id
        from issues p where p.id = c.privacy_parent_issue_id and p.company_id = c.company_id
        limit 1
      ) p
      where c.privacy_parent_issue_id is not null
        and (p.visibility = 'private' or exists (select 1 from projects pp where pp.id = p.project_id and pp.company_id = p.company_id and pp.visibility = 'private'))
      limit 1)
    )
    select 1 from privacy_ancestors n
    where ${implicit} or ${grant} or ${projectMember}
      or (n.id = "issues"."id" and ${issueChannelMember}
        and not exists (select 1 from projects pp where pp.id = n.project_id and pp.company_id = n.company_id and pp.visibility = 'private')
        and not exists (
          select 1 from privacy_ancestors restricted
          left join projects private_project on private_project.id = restricted.project_id
            and private_project.company_id = restricted.company_id
          where restricted.id <> n.id and (restricted.visibility = 'private' or private_project.visibility = 'private')
        ))
      or not exists (
        select 1 from privacy_ancestors restricted
        left join projects private_project on private_project.id = restricted.project_id
          and private_project.company_id = restricted.company_id
        where restricted.visibility = 'private' or private_project.visibility = 'private'
      )
  )), false)`;
}

function issuePrivacyPrincipalCondition(actor: AuthorizationActor): SQL<boolean> {
  return issuePrivacyPrincipalConditionForPrincipal(issuePrivacyPrincipal(actor));
}

function issuePrivacyConditionForShape(
  shape: SingleActorPrivacyShape,
  options: { joinedProject?: boolean } = {},
): SQL<boolean> {
  if (shape === "none") return issuePrivacyPrincipalConditionForPrincipal(null, options);
  if (shape === "user") {
    return issuePrivacyPrincipalConditionForPrincipal({ type: "user", id: sql.placeholder("principalId") }, options);
  }
  let condition = issuePrivacyPrincipalConditionForPrincipal({ type: "agent", id: sql.placeholder("principalId") }, options);
  const userCount = shape === "agent:2" ? 2 : shape === "agent:1" ? 1 : 0;
  for (let index = 0; index < userCount; index += 1) {
    const userPlaceholder = sql.placeholder(`userId${index}`);
    condition = sql<boolean>`(${condition}
      and ${issuePrivacyPrincipalConditionForPrincipal({ type: "user", id: userPlaceholder }, options)}
      and exists (select 1 from ${companyMemberships} m where m.company_id = "issues"."company_id"
        and m.principal_type = 'user' and m.principal_id = ${privacyTextExpr(userPlaceholder)} and m.status = 'active'))`;
  }
  return condition;
}

function issuePrivacyCondition(actor: AuthorizationActor): SQL<boolean> {
  const own = issuePrivacyPrincipalCondition(actor);
  const userIds = actor.type === "agent"
    ? [...new Set([actor.onBehalfOfUserId, actor.authorizingUserId].filter((id): id is string => !!id))] : [];
  return userIds.reduce((condition, userId) => sql<boolean>`(${condition}
    and ${issuePrivacyPrincipalCondition({ type: "board", userId, ignoreInstanceAdmin: true })}
    and exists (select 1 from ${companyMemberships} m where m.company_id = ${issues.companyId}
      and m.principal_type = 'user' and m.principal_id = ${userId} and m.status = 'active'))`, own);
}
export async function canActorReadIssuePrivacy(db: Db | DbTransaction, actor: AuthorizationActor, issue: IssuePrivacyRow) {
  if (supportsPreparedStatements(db)) {
    const { shape, params } = singleActorPrivacyBinding(actor);
    return authorizationCanReadIssuePrivacyStatement(db, shape)
      .execute({ ...params, issueId: issue.id, companyId: issue.companyId })
      .then(rows => rows.length > 0);
  }
  return db.select({ id: issues.id }).from(issues)
    .where(and(eq(issues.id, issue.id), eq(issues.companyId, issue.companyId), issuePrivacyCondition(actor)))
    .limit(1).then(rows => rows.length > 0);
}

export async function listActorReadableIssueIds(
  db: Db | DbTransaction,
  actor: AuthorizationActor,
  companyId: string,
  issueIds: string[],
): Promise<Set<string>> {
  if (issueIds.length === 0) return new Set();
  const rows = await db.select({ id: issues.id }).from(issues)
    .where(and(inArray(issues.id, issueIds), eq(issues.companyId, companyId), issuePrivacyCondition(actor)));
  return new Set(rows.map(({ id }) => id));
}

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type AuthorizationDb = Db | DbTransaction;

function supportsPreparedStatements(db: AuthorizationDb): boolean {
  return typeof (db as { transaction?: unknown }).transaction === "function" && "_" in db;
}

const authorizationInstanceAdminStatement = preparedStatement((db: AuthorizationDb) =>
  db
    .select({ id: instanceUserRoles.id })
    .from(instanceUserRoles)
    .where(and(eq(instanceUserRoles.userId, sql.placeholder("userId")), eq(instanceUserRoles.role, "instance_admin")))
    .limit(1)
    .prepare("authorization_instance_admin"),
);

const authorizationActiveMembershipStatement = preparedStatement((db: AuthorizationDb) =>
  db
    .select()
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, sql.placeholder("companyId")),
        eq(companyMemberships.principalType, sql.placeholder("principalType")),
        eq(companyMemberships.principalId, sql.placeholder("principalId")),
        eq(companyMemberships.status, "active"),
      ),
    )
    .prepare("authorization_active_membership"),
);

const authorizationAuthUserStatement = preparedStatement((db: AuthorizationDb) =>
  db
    .select({ id: authUsers.id })
    .from(authUsers)
    .where(eq(authUsers.id, sql.placeholder("userId")))
    .prepare("authorization_auth_user"),
);

const authorizationPrincipalGrantStatement = preparedStatement((db: AuthorizationDb) =>
  db
    .select()
    .from(principalPermissionGrants)
    .where(
      and(
        eq(principalPermissionGrants.companyId, sql.placeholder("companyId")),
        eq(principalPermissionGrants.principalType, sql.placeholder("principalType")),
        eq(principalPermissionGrants.principalId, sql.placeholder("principalId")),
        eq(principalPermissionGrants.permissionKey, sql.placeholder("permissionKey")),
      ),
    )
    .prepare("authorization_principal_grant"),
);

const authorizationLoadAgentStatement = preparedStatement((db: AuthorizationDb) =>
  db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      role: agents.role,
      status: agents.status,
      reportsTo: agents.reportsTo,
      permissions: agents.permissions,
    })
    .from(agents)
    .where(eq(agents.id, sql.placeholder("agentId")))
    .prepare("authorization_load_agent"),
);

const authorizationLoadProjectStatement = preparedStatement((db: AuthorizationDb) =>
  db
    .select({
      id: projects.id,
      companyId: projects.companyId,
      executionWorkspacePolicy: projects.executionWorkspacePolicy,
    })
    .from(projects)
    .where(eq(projects.id, sql.placeholder("projectId")))
    .prepare("authorization_load_project"),
);

const authorizationLoadIssueStatement = preparedStatement((db: AuthorizationDb) =>
  db
    .select({
      id: issues.id,
      companyId: issues.companyId,
      projectId: issues.projectId,
      parentId: issues.parentId,
      assigneeAgentId: issues.assigneeAgentId,
      assigneeUserId: issues.assigneeUserId,
      createdByAgentId: issues.createdByAgentId,
      conversationAgentId: issues.conversationAgentId,
      conversationUserId: issues.conversationUserId,
      checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId,
      status: issues.status,
      executionPolicy: issues.executionPolicy,
      sourceTrust: issues.sourceTrust,
      originKind: issues.originKind,
      originId: issues.originId,
    })
    .from(issues)
    .where(eq(issues.id, sql.placeholder("issueId")))
    .prepare("authorization_load_issue"),
);

const authorizationLoadRunPolicyStatement = preparedStatement((db: AuthorizationDb) =>
  db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object('executionPolicy', ${heartbeatRuns.contextSnapshot}->'executionPolicy')`,
    })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, sql.placeholder("runId")))
    .prepare("authorization_load_run_policy"),
);

const authorizationLoadRunIssueIdStatement = preparedStatement((db: AuthorizationDb) =>
  db
    .select({
      issueId: heartbeatRuns.issueId,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object('issueId', ${heartbeatRuns.contextSnapshot}->'issueId', 'taskId', ${heartbeatRuns.contextSnapshot}->'taskId')`,
    })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, sql.placeholder("runId")))
    .prepare("authorization_load_run_issue_id"),
);

const authorizationCanReadProjectPrivacyStatement = preparedStatements(
  (db: AuthorizationDb, shape: SingleActorPrivacyShape) =>
    db
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.id, sql.placeholder("projectId")),
          eq(projects.companyId, sql.placeholder("companyId")),
          projectPrivacyConditionForShape(shape),
        ),
      )
      .limit(1)
      .prepare(`authorization_can_read_project_privacy_${shape.replace(":", "_")}`),
);

const authorizationCanReadIssuePrivacyStatement = preparedStatements(
  (db: AuthorizationDb, shape: SingleActorPrivacyShape) =>
    db
      .select({ id: issues.id })
      .from(issues)
      .where(
        and(
          eq(issues.id, sql.placeholder("issueId")),
          eq(issues.companyId, sql.placeholder("companyId")),
          issuePrivacyConditionForShape(shape),
        ),
      )
      .limit(1)
      .prepare(`authorization_can_read_issue_privacy_${shape.replace(":", "_")}`),
);

const authorizationLoadDashboardIssueStatement = preparedStatement((db: AuthorizationDb) =>
  db
    .select({
      originKind: issues.originKind,
      originId: issues.originId,
      responsibleUserId: issues.responsibleUserId,
      assigneeAgentId: issues.assigneeAgentId,
    })
    .from(issues)
    .where(and(eq(issues.id, sql.placeholder("issueId")), eq(issues.companyId, sql.placeholder("companyId"))))
    .prepare("authorization_load_dashboard_issue"),
);

const authorizationReadProjectPrivacyStatement = preparedStatements(
  (db: AuthorizationDb, shape: SingleActorPrivacyShape) =>
    db
      .select({
        id: projects.id,
        companyId: projects.companyId,
        visibility: projects.visibility,
        readable: sql<boolean>`(${projectPrivacyConditionForShape(shape)})`.mapWith((value) => value === true || value === "t"),
      })
      .from(projects)
      .where(and(eq(projects.id, sql.placeholder("projectId")), eq(projects.companyId, sql.placeholder("companyId"))))
      .prepare(`authorization_read_project_privacy_${shape.replace(":", "_")}`),
);

const authorizationReadIssuePrivacyStatement = preparedStatements(
  (db: AuthorizationDb, shape: SingleActorPrivacyShape) =>
    db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        originKind: issues.originKind,
        originId: issues.originId,
        visibility: issues.visibility,
        privacyRootIssueId: issues.privacyRootIssueId,
        responsibleUserId: issues.responsibleUserId,
        createdByUserId: issues.createdByUserId,
        assigneeUserId: issues.assigneeUserId,
        assigneeAgentId: issues.assigneeAgentId,
        projectId: issues.projectId,
        readable: sql<boolean>`(${issuePrivacyConditionForShape(shape)})`.mapWith((value) => value === true || value === "t"),
      })
      .from(issues)
      .where(and(eq(issues.id, sql.placeholder("issueId")), eq(issues.companyId, sql.placeholder("companyId"))))
      .prepare(`authorization_read_issue_privacy_${shape.replace(":", "_")}`),
);

function chunkIdsAt500(ids: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let offset = 0; offset < ids.length; offset += 500) {
    chunks.push(ids.slice(offset, offset + 500));
  }
  return chunks;
}

function trustPolicyJsonProjectionSql(
  column: typeof issues.executionPolicy | typeof projects.executionWorkspacePolicy,
) {
  return sql<Record<string, unknown> | null>`case
    when ${column} ?| array['trustPreset', 'reviewPreset', 'authorizationPolicy']
      then case
        when jsonb_typeof(${column}) = 'object'
          then jsonb_build_object(
            'trustPreset', ${column}->'trustPreset',
            'reviewPreset', ${column}->'reviewPreset',
            'authorizationPolicy', ${column}->'authorizationPolicy'
          )
        else null
      end
    else null
  end`;
}

const authorizationDecideBypassIssuesStatement = preparedStatement((db: AuthorizationDb) =>
  db
    .select({
      id: issues.id, companyId: issues.companyId, projectId: issues.projectId, parentId: issues.parentId,
      assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId, createdByAgentId: issues.createdByAgentId,
      conversationAgentId: issues.conversationAgentId, conversationUserId: issues.conversationUserId,
      checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId,
      status: issues.status, originKind: issues.originKind, originId: issues.originId,
      visibility: issues.visibility, privacyRootIssueId: issues.privacyRootIssueId,
      responsibleUserId: issues.responsibleUserId, createdByUserId: issues.createdByUserId,
    })
    .from(issues)
    .where(sql`${issues.id} = ANY(${sql.placeholder("ids")}::uuid[])`)
    .prepare("authorization_decide_bypass_issues"),
);

const authorizationDecideSingleActorIssuesStatement = preparedStatements(
  (db: AuthorizationDb, shape: SingleActorPrivacyShape) =>
    db
      .select({
        id: issues.id, companyId: issues.companyId, projectId: issues.projectId, parentId: issues.parentId,
        assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId, createdByAgentId: issues.createdByAgentId,
        conversationAgentId: issues.conversationAgentId, conversationUserId: issues.conversationUserId,
        checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId,
        status: issues.status,
        executionPolicy: shape.startsWith("agent:")
          ? trustPolicyJsonProjectionSql(issues.executionPolicy)
          : sql<Record<string, unknown> | null>`null`,
        originKind: issues.originKind, originId: issues.originId,
        visibility: issues.visibility, privacyRootIssueId: issues.privacyRootIssueId,
        responsibleUserId: issues.responsibleUserId, createdByUserId: issues.createdByUserId,
        readable: issuePrivacyConditionForShape(shape, { joinedProject: true }),
        projectCompanyId: projects.companyId,
        projectHasExecutionWorkspacePolicy: shape.startsWith("agent:")
          ? sql<boolean>`(${projects.executionWorkspacePolicy} is not null)`
          : sql<boolean>`false`,
        projectVisibility: projects.visibility,
        projectReadable: sql<boolean | null>`case when ${projects.id} is null then null else (${projectPrivacyConditionForShape(shape)}) end`,
      })
      .from(issues)
      .leftJoin(projects, eq(projects.id, issues.projectId))
      .where(sql`${issues.id} = ANY(${sql.placeholder("ids")}::uuid[])`)
      .prepare(`authorization_decide_single_actor_issues_${shape.replace(":", "_")}`),
);

const authorizationDecideSingleAgentIssuesStatement = preparedStatements(
  (db: AuthorizationDb, shape: "agent:0" | "agent:1" | "agent:2") =>
    db
      .select({
        id: issues.id, companyId: issues.companyId, projectId: issues.projectId, parentId: issues.parentId,
        assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId, createdByAgentId: issues.createdByAgentId,
        conversationAgentId: issues.conversationAgentId, conversationUserId: issues.conversationUserId,
        checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId,
        status: issues.status,
        executionPolicy: trustPolicyJsonProjectionSql(issues.executionPolicy),
        originKind: issues.originKind, originId: issues.originId,
        visibility: issues.visibility, privacyRootIssueId: issues.privacyRootIssueId,
        responsibleUserId: issues.responsibleUserId, createdByUserId: issues.createdByUserId,
        readable: issuePrivacyConditionForShape(shape, { joinedProject: true }),
        projectCompanyId: projects.companyId,
        projectHasExecutionWorkspacePolicy: sql<boolean>`(${projects.executionWorkspacePolicy} is not null)`,
        projectVisibility: projects.visibility,
        projectReadable: sql<boolean | null>`case when ${projects.id} is null then null else (${projectPrivacyConditionForShape(shape)}) end`,
        actorAgentId: agents.id,
        actorAgentCompanyId: agents.companyId,
        actorAgentRole: agents.role,
        actorAgentStatus: agents.status,
        actorAgentReportsTo: agents.reportsTo,
        actorAgentPermissions: agents.permissions,
        actorRunId: heartbeatRuns.id,
        actorRunCompanyId: heartbeatRuns.companyId,
        actorRunAgentId: heartbeatRuns.agentId,
        actorRunContextSnapshot: sql<Record<string, unknown> | null>`case when ${heartbeatRuns.id} is null then null else jsonb_build_object('executionPolicy', ${heartbeatRuns.contextSnapshot}->'executionPolicy') end`,
      })
      .from(issues)
      .leftJoin(projects, eq(projects.id, issues.projectId))
      .leftJoin(agents, sql`${agents.id} = ${sql.placeholder("principalId")}::uuid`)
      .leftJoin(heartbeatRuns, sql`${heartbeatRuns.id} = ${sql.placeholder("actorRunId")}::uuid`)
      .where(sql`${issues.id} = ANY(${sql.placeholder("ids")}::uuid[])`)
      .prepare(`authorization_decide_single_agent_issues_${shape.replace(":", "_")}`),
);

const authorizationDecideSingleActorProjectsStatement = preparedStatements(
  (db: AuthorizationDb, shape: SingleActorPrivacyShape) =>
    db
      .select({
        id: projects.id, companyId: projects.companyId,
        executionWorkspacePolicy: shape.startsWith("agent:")
          ? trustPolicyJsonProjectionSql(projects.executionWorkspacePolicy)
          : sql<Record<string, unknown> | null>`null`,
        visibility: projects.visibility,
        readable: projectPrivacyConditionForShape(shape),
      })
      .from(projects)
      .where(sql`${projects.id} = ANY(${sql.placeholder("ids")}::uuid[])`)
      .prepare(`authorization_decide_single_actor_projects_${shape.replace(":", "_")}`),
);

export const authorizationPreparedStatements = {
  loadAgent: authorizationLoadAgentStatement,
  loadRunPolicy: authorizationLoadRunPolicyStatement,
  loadIssue: authorizationLoadIssueStatement,
  activeMembership: authorizationActiveMembershipStatement,
  decideBypassIssues: authorizationDecideBypassIssuesStatement,
  decideSingleActorIssues: authorizationDecideSingleActorIssuesStatement,
  decideSingleActorProjects: authorizationDecideSingleActorProjectsStatement,
  canReadIssuePrivacy: authorizationCanReadIssuePrivacyStatement,
  canReadProjectPrivacy: authorizationCanReadProjectPrivacyStatement,
  readIssuePrivacy: authorizationReadIssuePrivacyStatement,
  readProjectPrivacy: authorizationReadProjectPrivacyStatement,
};

/** Filter every externally reachable task query with the same privacy predicate. */
export async function readInstanceAdmin(db: Db | DbTransaction, userId: string): Promise<boolean> {
  return readCachedInstanceAdmin(db, userId, () =>
    (supportsPreparedStatements(db)
      ? authorizationInstanceAdminStatement(db).execute({ userId })
      : db
        .select({ id: instanceUserRoles.id })
        .from(instanceUserRoles)
        .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
        .limit(1)
    ).then((rows) => rows.length > 0));
}

export type BoardIssueReadShape =
  | "board:bypass"
  | "board:bypass:support"
  | "board:user"
  | "board:user:support";

export async function resolveBoardIssueReadShape(
  _db: Db | DbTransaction,
  actor: AuthorizationActor,
): Promise<BoardIssueReadShape | null> {
  if (actor.type !== "board" || !actor.userId || actor.authorizingUserId) return null;
  const support = isCloudSupportSession(actor);
  if (
    issuePrivacyMode() !== "enforce"
    || actor.source === "local_implicit"
  ) {
    return support ? "board:bypass:support" : "board:bypass";
  }
  return support ? "board:user:support" : "board:user";
}

export function boardIssueReadConditionForShape(
  shape: BoardIssueReadShape,
  userIdPlaceholder: ReturnType<typeof sql.placeholder> = sql.placeholder("userId"),
): SQL<boolean> {
  const support = shape.endsWith(":support");
  const personal = dashboardConversationConditionForBoard(userIdPlaceholder, support);
  if (shape === "board:bypass" || shape === "board:bypass:support") {
    return personal;
  }
  return sql<boolean>`(${personal} and ${issuePrivacyPrincipalConditionForPrincipal({ type: "user", id: userIdPlaceholder })})`;
}

export async function issueReadSqlCondition(_db: Db | DbTransaction, actor: AuthorizationActor): Promise<SQL<boolean>> {
  const base = dashboardConversationCondition(actor);
  if (actor.authorizingUserId) return sql<boolean>`(${base} and ${issuePrivacyCondition(actor)})`;
  if (issuePrivacyMode() !== "enforce") return base;
  if (actor.source === "local_implicit") return base;
  return sql<boolean>`(${base} and ${issuePrivacyCondition(actor)})`;
}

/** SQL equivalent used for project list/search pushdown. */
export async function projectReadSqlCondition(_db: Db | DbTransaction, actor: AuthorizationActor): Promise<SQL<boolean>> {
  if (actor.authorizingUserId) return projectPrivacyCondition(actor);
  if (issuePrivacyMode() !== "enforce") return sql<boolean>`true`;
  if (actor.source === "local_implicit") return sql<boolean>`true`;
  return projectPrivacyCondition(actor);
}

function responsibleUserSnapshotTtlMs() {
  const raw = process.env.PAPERCLIP_RESPONSIBLE_USER_AUTHZ_CACHE_TTL_MS?.trim();
  if (!raw) return 5_000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 5_000;
}
export function responsibleUserAuthzShadowMode() {
  const mode = process.env.PAPERCLIP_RESPONSIBLE_USER_AUTHZ_MODE?.trim().toLowerCase();
  const shadow = process.env.PAPERCLIP_RESPONSIBLE_USER_AUTHZ_SHADOW?.trim().toLowerCase();
  return mode === "shadow" || shadow === "1" || shadow === "true" || shadow === "yes";
}

function activeActorMembership(
  memberships: Array<{ companyId: string; membershipRole?: string | null; status?: string }> | null | undefined,
  companyId: string,
) {
  return memberships?.find((membership) => membership.companyId === companyId && membership.status === "active") ?? null;
}

function activeResponsibleUserCanAuthorizeIssueAction(
  action: AuthorizationAction,
  membership: ResponsibleUserSnapshot["activeMembership"],
) {
  return Boolean(
    membership &&
    membership.status === "active" &&
    membership.membershipRole !== "viewer" &&
    (action === "issue:comment" || action === "issue:mutate")
  );
}

function activeResponsibleUserCanAuthorizeAgentGrantedSkillChange(
  action: AuthorizationAction,
  membership: ResponsibleUserSnapshot["activeMembership"],
  agentDecision: AuthorizationDecision,
  actorAgentId: string | null | undefined,
) {
  return Boolean(
    action === "skill_config:update" &&
    membership &&
    membership.status === "active" &&
    membership.membershipRole !== "viewer" &&
    agentDecision.allowed &&
    (agentDecision.reason === "allow_direct_change" || agentDecision.reason === "allow_consented_change") &&
    agentDecision.grant?.principalType === "agent" &&
    agentDecision.grant.principalId === actorAgentId &&
    (agentDecision.grant.permissionKey === "skills:create" ||
      agentDecision.grant.permissionKey === "skills:suggest-changes"),
  );
}

function scopeBoolean(scope: Record<string, unknown> | null | undefined, key: string) {
  return scope?.[key] === true;
}

function withoutScopeKey(scope: Record<string, unknown> | null | undefined, key: string) {
  if (!scope) return scope;
  const { [key]: _removed, ...rest } = scope;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

export function authorizationDeniedDetails(decision: AuthorizationDecision) {
  return {
    ...decision.interactionDenial,
    ...(decision.code ? { code: decision.code } : {}),
    reason: decision.reason,
  };
}

type ReadAuthorizationSnapshot = {
  boardPermission?: RetainedAuthorizationRows["boardPermission"];
  /** `readable` is absent when the actor's privacy predicate was not evaluated; decide() then reads it. */
  issues: Map<string, IssueAuthorizationRow & IssuePrivacyRow & { readable?: boolean }>;
  projects: Map<string, ProjectAuthorizationRow & Partial<ProjectPrivacyRow> & { readable?: boolean }>;
  agents: Map<string, AgentAuthorizationRow | null>;
  runs: Map<string, {
    companyId: string; agentId: string; contextSnapshot: Record<string, unknown>;
    /** Null means no human direction. Omit when the query did not check. */
    humanDirectedIssueId?: string | null;
  } | null>;
  memo: Map<string, Promise<unknown>>;
  /** Whether a user row exists, read in the same request. */
  users?: Map<string, boolean>;
  /** Active user membership in a company, read in the same request. */
  responsibleUserMemberships?: Map<string, { companyId: string; membershipRole: string | null; status: string } | null>;
  /** A task privacy result evaluated in the caller's read; used only for the same task and privacy actor. */
  issuePrivacy?: { issueId: string; actorKey: string; readable: boolean };
};

/** The parts of an actor that the issue privacy predicate reads. */
function issuePrivacyActorKey(actor: AuthorizationActor): string {
  const agent = actor.type === "agent";
  return JSON.stringify([actor.type, issuePrivacyPrincipal(actor)?.id ?? null,
    agent ? actor.onBehalfOfUserId ?? null : null, agent ? actor.authorizingUserId ?? null : null]);
}

/**
 * A column that evaluates decide()'s task privacy predicate for one actor in
 * the caller's own read of an `issues` row. Only this module creates it; see
 * `issueReadPrivacySelection`.
 */
export type IssueReadPrivacySelection = {
  readonly column: SQL<boolean>;
  readonly actorKey: string;
};
const issuedPrivacySelections = new WeakSet<IssueReadPrivacySelection>();

/**
 * The task privacy column for `actor`, to select with the `issues` row (it
 * references the unaliased `issues` table), or null when decide() would not
 * use it. Pass the selection and its value as `RetainedAuthorizationRows.issuePrivacy`.
 * decide() uses the value only for the same task and an actor with the same
 * privacy identity; otherwise it reads privacy itself.
 */
export function issueReadPrivacySelection(actor: AuthorizationActor): IssueReadPrivacySelection | null {
  if (!actor.authorizingUserId && issuePrivacyMode() === "off") return null;
  const selection: IssueReadPrivacySelection = Object.freeze({
    column: sql<boolean>`(${issuePrivacyCondition(actor)})`.mapWith((value) => value === true || value === "t"),
    actorKey: issuePrivacyActorKey(actor),
  });
  issuedPrivacySelections.add(selection);
  return selection;
}

/**
 * Raw rows a caller already read in the same request (for example the native
 * runner's run/task/agent binding), so decide() does not read them again.
 * Every row must be the current row for its id; decide() applies its usual
 * company, status, policy, privacy and membership rules to them unchanged.
 */
export type RetainedAuthorizationRows = {
  boardPermission?: {
    membership: Pick<typeof companyMemberships.$inferSelect, "companyId" | "principalType" | "principalId" | "status" | "membershipRole">;
    instanceAdmin: Pick<typeof instanceUserRoles.$inferSelect, "userId" | "role"> | null;
    permissionKey: PermissionKey;
    grant: Pick<typeof principalPermissionGrants.$inferSelect, "companyId" | "principalType" | "principalId" | "permissionKey" | "scope"> | null;
  };
  agent?: AgentAuthorizationRow;
  issue?: IssueAuthorizationRow & IssuePrivacyRow;
  /** The issue's project row. Project privacy is still read when needed. */
  project?: ProjectAuthorizationRow;
  run?: { id: string; companyId: string; agentId: string; contextSnapshot: unknown };
  /** The responsible or authorizing user's id and whether its user row exists. */
  user?: { id: string; exists: boolean };
  /** The responsible user's active membership row in the company, read in the same request. */
  responsibleUserMembership?: {
    companyId: string;
    userId: string;
    membership: { companyId: string; membershipRole: string | null; status: string } | null;
  };
  /** The value of an `issueReadPrivacySelection` column read with `issue`. */
  issuePrivacy?: { selection: IssueReadPrivacySelection; readable: unknown };
};

/** An authorization service that uses rows the caller already read in this request. */
export function authorizationServiceWithRetainedRows(db: Db | DbTransaction, retained: RetainedAuthorizationRows) {
  const snapshot: ReadAuthorizationSnapshot = { issues: new Map(), projects: new Map(), agents: new Map(), runs: new Map(), memo: new Map(), users: new Map(), responsibleUserMemberships: new Map() };
  if (retained.boardPermission?.membership.principalType === "user" && retained.boardPermission.membership.status === "active") {
    snapshot.boardPermission = retained.boardPermission;
  }
  if (retained.agent) {
    const { id, companyId, role, status, reportsTo, permissions } = retained.agent;
    snapshot.agents.set(id, { id, companyId, role, status, reportsTo, permissions });
  }
  if (retained.issue) {
    // Raw rows only: a privacy verdict reaches decide() only through issuePrivacy.
    const { readable: _readable, ...issue } = retained.issue as typeof retained.issue & { readable?: unknown };
    snapshot.issues.set(issue.id, issue);
    const privacy = retained.issuePrivacy;
    if (privacy && issuedPrivacySelections.has(privacy.selection) && typeof privacy.readable === "boolean") {
      snapshot.issuePrivacy = { issueId: issue.id, actorKey: privacy.selection.actorKey, readable: privacy.readable };
    }
  }
  if (retained.project) {
    const { id, companyId, executionWorkspacePolicy } = retained.project;
    snapshot.projects.set(id, { id, companyId, executionWorkspacePolicy });
  }
  if (retained.run) {
    snapshot.runs.set(retained.run.id, { companyId: retained.run.companyId, agentId: retained.run.agentId,
      contextSnapshot: isPlainRecord(retained.run.contextSnapshot) ? retained.run.contextSnapshot : {} });
  }
  if (retained.user) snapshot.users!.set(retained.user.id, retained.user.exists);
  if (retained.responsibleUserMembership) {
    snapshot.responsibleUserMemberships!.set(
      `${retained.responsibleUserMembership.companyId}:${retained.responsibleUserMembership.userId}`,
      retained.responsibleUserMembership.membership,
    );
  }
  return createAuthorizationService(db, snapshot);
}

type ReadAuthorizationResource = Extract<AuthorizationResource, { type: "issue" | "project" | "company" | "agent" }>;

/** Per-resource decisions of one batched read that run at the same time. */
export const READ_DECISION_CONCURRENCY = 8;

/** Maps in input order with bounded concurrency; stops starting work after the first failure. */
async function mapWithConcurrency<T, R>(items: readonly T[], concurrency: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0, failed = false;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try { results[index] = await mapper(items[index]!); } catch (error) { failed = true; throw error; }
    }
  }));
  return results;
}

export function authorizationService(db: Db | DbTransaction) {
  return createAuthorizationService(db);
}

/** Check each run with its own agent, authorizing user and responsible person.
 * The caller supplies current delegations, never an agent/user cross product.
 * The normal decision still checks trust boundaries and personal conversations. */
export async function readableAgentRunIds(
  db: Db | DbTransaction, companyId: string, authorizingUsers: ReadonlyMap<string, string>, runIds: readonly string[],
) {
  if (!runIds.length || !authorizingUsers.size) return new Set<string>();
  const operator = alias(authUsers, "run_operator");
  const membership = alias(companyMemberships, "operator_membership");
  const delegations = sql`unnest(${sql.param([...authorizingUsers.keys()])}::uuid[],
    ${sql.param([...authorizingUsers.values()])}::text[]) as delegated(agent_id, user_id)`;
  const responsible = heartbeatRuns.responsibleUserId;
  const rows = await db.select({
    runId: heartbeatRuns.id, responsible, userId: authUsers.id, membership: companyMemberships,
    humanDirectedIssueId: humanDirectedRunIssueSql(),
    operatorId: operator.id, operatorMembership: membership,
    agent: { id: agents.id, companyId: agents.companyId, role: agents.role, status: agents.status,
      reportsTo: agents.reportsTo, permissions: agents.permissions },
    policy: sql<Record<string, unknown>>`jsonb_build_object('executionPolicy', ${heartbeatRuns.contextSnapshot}->'executionPolicy')`,
    issue: {
      id: issues.id, companyId: issues.companyId, projectId: issues.projectId, parentId: issues.parentId,
      assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId, createdByAgentId: issues.createdByAgentId,
      conversationAgentId: issues.conversationAgentId, conversationUserId: issues.conversationUserId,
      checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId,
      status: issues.status, executionPolicy: issues.executionPolicy, sourceTrust: issues.sourceTrust,
      originKind: issues.originKind, originId: issues.originId, visibility: issues.visibility,
      privacyRootIssueId: issues.privacyRootIssueId, responsibleUserId: issues.responsibleUserId, createdByUserId: issues.createdByUserId,
    },
    project: { id: projects.id, companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy },
  }).from(heartbeatRuns)
    .innerJoin(delegations, sql`delegated.agent_id = ${heartbeatRuns.agentId}`)
    .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
    .innerJoin(operator, sql`${operator.id} = delegated.user_id and delegated.user_id <> ''`)
    .innerJoin(membership, and(eq(membership.companyId, heartbeatRuns.companyId),
      eq(membership.principalType, "user"), eq(membership.principalId, operator.id), eq(membership.status, "active")))
    .innerJoin(issues, and(eq(issues.companyId, heartbeatRuns.companyId),
      eq(issues.id, sql`coalesce(${heartbeatRuns.nativeIssueId}, ${heartbeatRuns.issueId})`)))
    .leftJoin(projects, and(eq(projects.id, issues.projectId), eq(projects.companyId, issues.companyId)))
    .leftJoin(authUsers, eq(authUsers.id, responsible))
    .leftJoin(companyMemberships, and(eq(companyMemberships.companyId, heartbeatRuns.companyId),
      eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, responsible), eq(companyMemberships.status, "active")))
    .where(and(eq(heartbeatRuns.companyId, companyId), inUuidArray(heartbeatRuns.id, runIds),
      isNull(issues.hiddenAt), isNull(issues.harnessKind),
      issuePrivacyPrincipalConditionForPrincipal({ type: "agent", id: sql`${heartbeatRuns.agentId}` }, { joinedProject: true }),
      issuePrivacyPrincipalConditionForPrincipal({ type: "user", id: sql`${operator.id}` }, { joinedProject: true }),
      or(isNull(responsible), and(sql`${companyMemberships.id} is not null`,
        issuePrivacyPrincipalConditionForPrincipal({ type: "user", id: responsible }, { joinedProject: true })))));

  const memo: ReadAuthorizationSnapshot["memo"] = new Map();
  const users = new Map<string, boolean>();
  for (const row of rows) {
    users.set(row.operatorId, true);
    memo.set(`membership:${companyId}:user:${row.operatorId}`, Promise.resolve(row.operatorMembership));
    if (!row.responsible) continue;
    users.set(row.responsible, !!row.userId);
    memo.set(`membership:${companyId}:user:${row.responsible}`, Promise.resolve(row.membership));
  }
  const decisions = await mapWithConcurrency(rows, READ_DECISION_CONCURRENCY, async row => {
    const { runId, issue, project, agent, operatorId } = row;
    const agentId = agent.id;
    const authorization = createAuthorizationService(db, {
      memo, users, agents: new Map([[agentId, agent]]), projects: project ? new Map([[project.id, project]]) : new Map(),
      runs: new Map([[runId, { companyId, agentId, contextSnapshot: row.policy, humanDirectedIssueId: row.humanDirectedIssueId }]]),
      // All three privacy predicates were applied for this exact run.
      issues: new Map([[issue.id, { ...issue, readable: true }]]),
    });
    return authorization.decide({
      actor: { type: "agent", companyId, agentId, runId, authorizingUserId: operatorId, onBehalfOfUserId: row.responsible },
      action: "issue:read", resource: { type: "issue", companyId, issueId: issue.id },
    });
  });
  return new Set(rows.filter((_, index) => decisions[index]?.allowed).map(row => row.runId));
}

function createAuthorizationService(db: Db | DbTransaction, readSnapshot?: ReadAuthorizationSnapshot) {
  function batchRead<T>(key: string, read: () => Promise<T>): Promise<T> {
    if (!readSnapshot) return read();
    let result = readSnapshot.memo.get(key);
    if (!result) { result = read(); readSnapshot.memo.set(key, result); }
    return result as Promise<T>;
  }

  async function decideReads(
    actor: AuthorizationActor,
    resources: ReadAuthorizationResource[],
    options?: {
      requireExistingIssues?: boolean;
      wrapDecision?: (
        resource: ReadAuthorizationResource,
        run: () => Promise<AuthorizationDecision>,
      ) => Promise<AuthorizationDecision>;
    },
  ): Promise<AuthorizationDecision[]> {
    return (await decideReadsForActors([actor], resources, options))[0];
  }

  async function decideIssueActions(
    actor: AuthorizationActor,
    action: "issue:read" | "issue:mutate",
    resources: ReadAuthorizationResource[],
    options?: {
      requireExistingIssues?: boolean;
      wrapDecision?: (
        resource: ReadAuthorizationResource,
        run: () => Promise<AuthorizationDecision>,
      ) => Promise<AuthorizationDecision>;
    },
  ): Promise<AuthorizationDecision[]> {
    return (await decideReadsForActors([actor], resources, { ...options, issueAction: action }))[0];
  }

  async function decideReadsForActors(
    actors: AuthorizationActor[],
    resources: ReadAuthorizationResource[],
    options?: {
      requireExistingIssues?: boolean;
      issueAction?: "issue:read" | "issue:mutate";
      wrapDecision?: (
        resource: ReadAuthorizationResource,
        run: () => Promise<AuthorizationDecision>,
      ) => Promise<AuthorizationDecision>;
    },
  ): Promise<AuthorizationDecision[][]> {
    if (!actors.length) return [];
    const memo = new Map<string, Promise<unknown>>();
    const agentRows: ReadAuthorizationSnapshot["agents"] = new Map();
    const runs: ReadAuthorizationSnapshot["runs"] = new Map();
    for (const actor of actors) {
      if (actor.type === "agent" && actor.agentId) {
        const seededAgent = readSeededActorAgent(actor, db, actor.agentId);
        if (seededAgent) agentRows.set(actor.agentId, seededAgent);
        if (actor.runId && actor.companyId) {
          const seededRun = readSeededActorRunRow(actor, db, actor.runId, actor.companyId, actor.agentId);
          if (seededRun) runs.set(actor.runId, seededRun);
        }
      }
    }
    const snapshots: ReadAuthorizationSnapshot[] = actors.map(() => ({ issues: new Map(), projects: new Map(), agents: agentRows, runs, memo }));
    const batchActors: ResponsibleUserActorWithMemo[] = actors.map(actor => ({ ...actor, __responsibleUserSnapshotMemo: undefined }));
    // Only canonical IDs take this fast path. Other inputs keep the ordinary
    // lookup behavior, including PostgreSQL's handling of invalid UUIDs.
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const runIds = resources.length ? [...new Set(batchActors.flatMap(actor => actor.type === "agent" && actor.runId
      && !runs.has(actor.runId) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(actor.runId) ? [actor.runId] : []))] : [];
    const allBypassPrivacy = batchActors.every((actor) =>
      actor.type === "board" && actor.source === "local_implicit",
    );
    const privacyKey = (actor: AuthorizationActor) => JSON.stringify([actor.type, actor.agentId, actor.userId, actor.onBehalfOfUserId]);
    const privacyActors = [...new Map(batchActors.map(actor => [privacyKey(actor), actor])).values()];
    const privacyIndexes = batchActors.map(actor => privacyActors.findIndex(peer => privacyKey(peer) === privacyKey(actor)));
    const issueIds = [...new Set(resources.flatMap(resource =>
      resource.type === "issue" && resource.issueId
      && (!options?.requireExistingIssues || uuidPattern.test(resource.issueId))
        ? [resource.issueId]
        : [],
    ))];
    const usePrepared = supportsPreparedStatements(db);
    const singlePrivacyBinding = usePrepared && privacyActors.length === 1
      ? singleActorPrivacyBinding(privacyActors[0]!)
      : null;
    const singleAgentShape = singlePrivacyBinding
      && (singlePrivacyBinding.shape === "agent:0" || singlePrivacyBinding.shape === "agent:1" || singlePrivacyBinding.shape === "agent:2")
      ? singlePrivacyBinding.shape
      : null;
    const foldSingleAgentContext = Boolean(
      !allBypassPrivacy
      && singleAgentShape
      && issueIds.length > 0
      && runIds.length <= 1
      && typeof singlePrivacyBinding?.params.principalId === "string"
      && uuidPattern.test(singlePrivacyBinding.params.principalId),
    );
    if (!foldSingleAgentContext) {
      for (let offset = 0; offset < runIds.length; offset += 500) {
        const ids = runIds.slice(offset, offset + 500);
        for (const id of ids) runs.set(id, null);
        const rows = ids.length === 1 && supportsPreparedStatements(db)
          ? await authorizationLoadRunPolicyStatement(db).execute({ runId: ids[0]! })
          : await db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
              contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object('executionPolicy', ${heartbeatRuns.contextSnapshot}->'executionPolicy')`,
            }).from(heartbeatRuns).where(ids.length === 1 ? eq(heartbeatRuns.id, ids[0]!) : inArray(heartbeatRuns.id, ids));
        for (const row of rows) runs.set(row.id, row);
      }
    }
    const eagerProjectIds = new Set(resources.flatMap(resource =>
      resource.type === "project" && resource.projectId
        ? [resource.projectId]
        : resource.type === "issue" && resource.projectId && (!singlePrivacyBinding || !resource.issueId)
          ? [resource.projectId]
          : [],
    ));
    const issueResourceProjectIds = singlePrivacyBinding
      ? new Set(resources.flatMap(resource =>
          resource.type === "issue" && resource.issueId && resource.projectId ? [resource.projectId] : [],
        ))
      : new Set<string>();
    const hasAgentActor = batchActors.some((actor) => actor.type === "agent");
    const loadProjectPrivacyChunks = async (idsToLoad: string[]) => {
      await mapWithConcurrency(chunkIdsAt500(idsToLoad), 2, async (chunkIds) => {
        if (singlePrivacyBinding) {
          const rows = await authorizationDecideSingleActorProjectsStatement(db, singlePrivacyBinding.shape)
            .execute({ ...singlePrivacyBinding.params, ids: chunkIds });
          for (const row of rows) for (let index = 0; index < snapshots.length; index++) {
            snapshots[index].projects.set(row.id, row);
          }
          return;
        }
        const rows = await db.select({ id: projects.id, companyId: projects.companyId,
          executionWorkspacePolicy: hasAgentActor
            ? trustPolicyJsonProjectionSql(projects.executionWorkspacePolicy)
            : sql<Record<string, unknown> | null>`null`,
          visibility: projects.visibility,
          readable: sql<boolean[]>`ARRAY[${sql.join(privacyActors.map(actor => projectPrivacyCondition(actor)), sql`, `)}]`,
        }).from(projects).where(chunkIds.every((id) => uuidPattern.test(id)) ? inUuidArray(projects.id, chunkIds) : inArray(projects.id, chunkIds));
        for (const row of rows) for (let index = 0; index < snapshots.length; index++) {
          snapshots[index].projects.set(row.id, { ...row, readable: row.readable[privacyIndexes[index]] });
        }
      });
    };
    if (allBypassPrivacy) {
      await mapWithConcurrency(chunkIdsAt500(issueIds), 2, async (chunkIds) => {
        const rows = usePrepared
          ? await authorizationDecideBypassIssuesStatement(db).execute({ ids: chunkIds })
          : await db.select({
            id: issues.id, companyId: issues.companyId, projectId: issues.projectId, parentId: issues.parentId,
            assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId, createdByAgentId: issues.createdByAgentId,
            conversationAgentId: issues.conversationAgentId, conversationUserId: issues.conversationUserId,
            checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId,
            status: issues.status, originKind: issues.originKind, originId: issues.originId,
            visibility: issues.visibility, privacyRootIssueId: issues.privacyRootIssueId,
            responsibleUserId: issues.responsibleUserId, createdByUserId: issues.createdByUserId,
          }).from(issues).where(chunkIds.every((id) => uuidPattern.test(id)) ? inUuidArray(issues.id, chunkIds) : inArray(issues.id, chunkIds));
        for (const row of rows) {
          const snapshotRow = { ...row, executionPolicy: null, readable: true };
          for (let index = 0; index < snapshots.length; index++) {
            snapshots[index].issues.set(row.id, snapshotRow);
          }
        }
      });
    } else {
      const discoveredProjectIds = new Set<string>();
      const loadIssuePrivacyChunks = async () => {
        await mapWithConcurrency(chunkIdsAt500(issueIds), 2, async (chunkIds) => {
          if (singlePrivacyBinding) {
            if (foldSingleAgentContext && singleAgentShape) {
              const actorAgentId = singlePrivacyBinding.params.principalId!;
              const actorRunId = runIds[0] ?? null;
              const rows = await authorizationDecideSingleAgentIssuesStatement(db, singleAgentShape)
                .execute({ ...singlePrivacyBinding.params, ids: chunkIds, actorRunId });
              if (rows.length > 0) {
                const first = rows[0]!;
                agentRows.set(
                  actorAgentId,
                  first.actorAgentId && first.actorAgentCompanyId && first.actorAgentRole && first.actorAgentStatus
                    ? {
                        id: first.actorAgentId,
                        companyId: first.actorAgentCompanyId,
                        role: first.actorAgentRole,
                        status: first.actorAgentStatus,
                        reportsTo: first.actorAgentReportsTo,
                        permissions: first.actorAgentPermissions,
                      }
                    : null,
                );
                if (actorRunId) {
                  runs.set(
                    actorRunId,
                    first.actorRunId && first.actorRunCompanyId && first.actorRunAgentId
                      ? {
                          companyId: first.actorRunCompanyId,
                          agentId: first.actorRunAgentId,
                          contextSnapshot: first.actorRunContextSnapshot ?? {},
                        }
                      : null,
                  );
                }
              }
              for (const row of rows) {
                const issueSnapshot = {
                  id: row.id,
                  companyId: row.companyId,
                  projectId: row.projectId,
                  parentId: row.parentId,
                  assigneeAgentId: row.assigneeAgentId,
                  assigneeUserId: row.assigneeUserId,
                  createdByAgentId: row.createdByAgentId,
                  conversationAgentId: row.conversationAgentId,
                  conversationUserId: row.conversationUserId,
                  checkoutRunId: row.checkoutRunId, executionRunId: row.executionRunId,
                  status: row.status,
                  executionPolicy: row.executionPolicy,
                  originKind: row.originKind,
                  originId: row.originId,
                  visibility: row.visibility,
                  privacyRootIssueId: row.privacyRootIssueId,
                  responsibleUserId: row.responsibleUserId,
                  createdByUserId: row.createdByUserId,
                  readable: row.readable,
                };
                if (row.projectId && row.projectHasExecutionWorkspacePolicy && !eagerProjectIds.has(row.projectId)) {
                  discoveredProjectIds.add(row.projectId);
                }
                const projectSnapshot =
                  row.projectId
                  && row.projectCompanyId !== null
                  && row.projectVisibility !== null
                  && !row.projectHasExecutionWorkspacePolicy
                  && !eagerProjectIds.has(row.projectId)
                  && !discoveredProjectIds.has(row.projectId)
                    ? {
                        id: row.projectId,
                        companyId: row.projectCompanyId,
                        executionWorkspacePolicy: null,
                        visibility: row.projectVisibility,
                        readable: row.projectReadable === true,
                      }
                    : null;
                for (let index = 0; index < snapshots.length; index++) {
                  snapshots[index].issues.set(row.id, issueSnapshot);
                  if (projectSnapshot && !snapshots[index].projects.has(projectSnapshot.id)) {
                    snapshots[index].projects.set(projectSnapshot.id, projectSnapshot);
                  }
                }
              }
              return;
            }
            const rows = await authorizationDecideSingleActorIssuesStatement(db, singlePrivacyBinding.shape)
              .execute({ ...singlePrivacyBinding.params, ids: chunkIds });
            for (const row of rows) {
              const issueSnapshot = {
                id: row.id,
                companyId: row.companyId,
                projectId: row.projectId,
                parentId: row.parentId,
                assigneeAgentId: row.assigneeAgentId,
                assigneeUserId: row.assigneeUserId,
                createdByAgentId: row.createdByAgentId,
                conversationAgentId: row.conversationAgentId,
                conversationUserId: row.conversationUserId,
                checkoutRunId: row.checkoutRunId, executionRunId: row.executionRunId,
                status: row.status,
                executionPolicy: row.executionPolicy,
                originKind: row.originKind,
                originId: row.originId,
                visibility: row.visibility,
                privacyRootIssueId: row.privacyRootIssueId,
                responsibleUserId: row.responsibleUserId,
                createdByUserId: row.createdByUserId,
                readable: row.readable,
              };
              if (row.projectId && row.projectHasExecutionWorkspacePolicy && !eagerProjectIds.has(row.projectId)) {
                discoveredProjectIds.add(row.projectId);
              }
              const projectSnapshot =
                row.projectId
                && row.projectCompanyId !== null
                && row.projectVisibility !== null
                && !row.projectHasExecutionWorkspacePolicy
                && !eagerProjectIds.has(row.projectId)
                && !discoveredProjectIds.has(row.projectId)
                  ? {
                      id: row.projectId,
                      companyId: row.projectCompanyId,
                      executionWorkspacePolicy: null,
                      visibility: row.projectVisibility,
                      readable: row.projectReadable === true,
                    }
                  : null;
              for (let index = 0; index < snapshots.length; index++) {
                snapshots[index].issues.set(row.id, issueSnapshot);
                if (projectSnapshot && !snapshots[index].projects.has(projectSnapshot.id)) {
                  snapshots[index].projects.set(projectSnapshot.id, projectSnapshot);
                }
              }
            }
            return;
          }
          const rows = await db.select({
            id: issues.id, companyId: issues.companyId, projectId: issues.projectId, parentId: issues.parentId,
            assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId, createdByAgentId: issues.createdByAgentId,
            conversationAgentId: issues.conversationAgentId, conversationUserId: issues.conversationUserId,
            checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId,
            status: issues.status,
            executionPolicy: hasAgentActor
              ? trustPolicyJsonProjectionSql(issues.executionPolicy)
              : sql<Record<string, unknown> | null>`null`,
            originKind: issues.originKind, originId: issues.originId,
            visibility: issues.visibility, privacyRootIssueId: issues.privacyRootIssueId,
            responsibleUserId: issues.responsibleUserId, createdByUserId: issues.createdByUserId,
            readable: sql<boolean[]>`ARRAY[${sql.join(privacyActors.map(actor => issuePrivacyCondition(actor)), sql`, `)}]`,
          }).from(issues).where(chunkIds.every((id) => uuidPattern.test(id)) ? inUuidArray(issues.id, chunkIds) : inArray(issues.id, chunkIds));
          for (const row of rows) {
            for (let index = 0; index < snapshots.length; index++) snapshots[index].issues.set(row.id, { ...row, readable: row.readable[privacyIndexes[index]] });
            if (row.projectId && !eagerProjectIds.has(row.projectId)) discoveredProjectIds.add(row.projectId);
          }
        });
      };
      await Promise.all([
        loadIssuePrivacyChunks(),
        loadProjectPrivacyChunks([...eagerProjectIds]),
      ]);
      for (const projectId of issueResourceProjectIds) {
        if (!eagerProjectIds.has(projectId) && !snapshots[0]!.projects.has(projectId)) {
          discoveredProjectIds.add(projectId);
        }
      }
      if (discoveredProjectIds.size > 0) {
        await loadProjectPrivacyChunks([...discoveredProjectIds].sort());
      }
    }
    const results: AuthorizationDecision[][] = [];
    for (let index = 0; index < batchActors.length; index++) {
      const batch = createAuthorizationService(db, snapshots[index]);
      // The batch has already read what the resources share. Checks that stay
      // per resource (a low-trust boundary's ancestry and mention grants) run
      // a few at a time, so a long list neither waits on them one by one nor
      // takes every pool connection at once.
      results.push(await mapWithConcurrency(resources, READ_DECISION_CONCURRENCY, resource => {
        const runDecision = () => {
          if (options?.requireExistingIssues && resource.type === "issue") {
            const existing = resource.issueId
              ? (snapshots[index]!.issues.get(resource.issueId) ?? snapshots[index]!.issues.get(resource.issueId.toLowerCase()))
              : undefined;
            if (!existing || existing.companyId !== resource.companyId) {
              return Promise.resolve(deny({
                action: "issue:read",
                reason: "deny_company_boundary",
                explanation: "Issue does not exist in the target company.",
              }));
            }
          }
          return batch.decide({
            actor: batchActors[index], resource,
            action: resource.type === "issue"
              ? (options?.issueAction ?? "issue:read")
              : resource.type === "project"
                ? "project:read"
                : resource.type === "agent"
                  ? "agent:read"
                  : "company_scope:read",
          });
        };
        return options?.wrapDecision ? options.wrapDecision(resource, runDecision) : runDecision();
      }));
    }
    return results;
  }

  async function isInstanceAdmin(userId: string | null | undefined): Promise<boolean> {
    if (!userId) return false;
    const retained = readSnapshot?.boardPermission;
    if (retained?.membership.principalId === userId) {
      return retained.instanceAdmin?.userId === userId && retained.instanceAdmin.role === "instance_admin";
    }
    return batchRead(`admin:${userId}`, () => readOncePerRequest(`admin:${userId}`, () => readInstanceAdmin(db, userId)));
  }

  async function getActiveMembership(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
  ) {
    const current = readSnapshot?.boardPermission?.membership;
    if (current?.companyId === companyId && current.principalType === principalType && current.principalId === principalId) return current;
    const key = `membership:${companyId}:${principalType}:${principalId}`;
    return batchRead(key, () => readOncePerRequest(key, () => readCachedActiveMembership(
      db,
      { companyId, principalType, principalId },
      () => (supportsPreparedStatements(db)
        ? authorizationActiveMembershipStatement(db).execute({ companyId, principalType, principalId })
        : db
          .select()
          .from(companyMemberships)
          .where(
            and(
              eq(companyMemberships.companyId, companyId),
              eq(companyMemberships.principalType, principalType),
              eq(companyMemberships.principalId, principalId),
              eq(companyMemberships.status, "active"),
            ),
          )
      ).then((rows) => rows[0] ?? null),
    )));
  }

  async function loadResponsibleUserSnapshot(companyId: string, userId: string): Promise<ResponsibleUserSnapshot> {
    const retainedUser = readSnapshot?.users?.get(userId);
    const membershipKey = `${companyId}:${userId}`;
    const hasRetainedMembership = readSnapshot?.responsibleUserMemberships?.has(membershipKey) ?? false;
    const retainedMembership = hasRetainedMembership ? readSnapshot!.responsibleUserMemberships!.get(membershipKey) ?? null : null;
    const [user, membershipRow] = await Promise.all([
      retainedUser !== undefined
        ? (retainedUser ? { id: userId } : null)
        : readOncePerAuthorizationCheck(`auth_user:${userId}`, () => (supportsPreparedStatements(db)
          ? authorizationAuthUserStatement(db).execute({ userId })
          : db.select({ id: authUsers.id }).from(authUsers).where(eq(authUsers.id, userId))
        ).then((rows) => rows[0] ?? null)),
      hasRetainedMembership ? retainedMembership : getActiveMembership(companyId, "user", userId),
    ]);
    const membership = membershipRow
      ? {
          companyId: membershipRow.companyId,
          membershipRole: membershipRow.membershipRole,
          status: membershipRow.status,
        }
      : null;
    return {
      userId,
      companyId,
      userExists: Boolean(user),
      activeMembership: user ? membership : null,
    };
  }

  function getResponsibleUserSnapshot(input: {
    actor: AuthorizationActor;
    companyId: string;
    userId: string;
  }): Promise<ResponsibleUserSnapshot> {
    const actorWithMemo = input.actor as ResponsibleUserActorWithMemo;
    const key = `${input.companyId}:${input.userId}`;
    actorWithMemo.__responsibleUserSnapshotMemo ??= new Map();
    const requestMemo = actorWithMemo.__responsibleUserSnapshotMemo.get(key);
    if (requestMemo) return requestMemo;

    const actorMembership = input.actor.onBehalfOfUserId === input.userId
      ? activeActorMembership(input.actor.onBehalfOfMemberships, input.companyId)
      : null;
    if (actorMembership) {
      const promise = Promise.resolve({
        userId: input.userId,
        companyId: input.companyId,
        userExists: true,
        activeMembership: actorMembership,
      });
      actorWithMemo.__responsibleUserSnapshotMemo.set(key, promise);
      return promise;
    }

    const promise = batchRead(`responsible:${input.companyId}:${input.userId}`,
      () => loadResponsibleUserSnapshot(input.companyId, input.userId));
    actorWithMemo.__responsibleUserSnapshotMemo.set(key, promise);
    void promise.catch(() => {
      if (actorWithMemo.__responsibleUserSnapshotMemo?.get(key) === promise) {
        actorWithMemo.__responsibleUserSnapshotMemo.delete(key);
      }
    });
    return promise;
  }

  async function findGrant(
    companyId: string,
    principalType: PrincipalType,
    principalId: string,
    permissionKey: PermissionKey,
  ) {
    const retained = readSnapshot?.boardPermission;
    if (retained?.permissionKey === permissionKey && retained.membership.companyId === companyId &&
        retained.membership.principalType === principalType && retained.membership.principalId === principalId) {
      const { grant } = retained;
      return grant?.companyId === companyId && grant.principalType === principalType &&
        grant.principalId === principalId && grant.permissionKey === permissionKey ? grant : null;
    }
    const grantKey = `grant:${companyId}:${principalType}:${principalId}:${permissionKey}`;
    return batchRead(grantKey, () => readOncePerAuthorizationCheck(grantKey, () =>
      readCachedPermissionGrant(db, { companyId, principalType, principalId, permissionKey }, () =>
        (supportsPreparedStatements(db)
          ? authorizationPrincipalGrantStatement(db).execute({ companyId, principalType, principalId, permissionKey })
          : db
            .select()
            .from(principalPermissionGrants)
            .where(
              and(
                eq(principalPermissionGrants.companyId, companyId),
                eq(principalPermissionGrants.principalType, principalType),
                eq(principalPermissionGrants.principalId, principalId),
                eq(principalPermissionGrants.permissionKey, permissionKey),
              ),
            )
        ).then((rows) => rows[0] ?? null))));
  }

  async function decidePrincipalGrant(input: {
    companyId: string;
    principalType: PrincipalType;
    principalId: string;
    action: AuthorizationAction;
    permissionKey: PermissionKey;
    scope?: Record<string, unknown> | null;
  }): Promise<PrincipalGrantDecision> {
    const membership = await getActiveMembership(input.companyId, input.principalType, input.principalId);
    if (!membership) {
      return deny({
        action: input.action,
        reason: "deny_missing_membership",
        explanation: input.principalType === "agent" ? "This agent is not an active member of this company." : "This user is not an active member of this company.",
      });
    }

    const grant = await findGrant(input.companyId, input.principalType, input.principalId, input.permissionKey);
    if (!grant) {
      if (
        input.principalType === "user"
        && input.permissionKey.startsWith("tools:")
        && (membership.membershipRole === "owner" || membership.membershipRole === "admin")
        && grantsForHumanRole(normalizeHumanRole(membership.membershipRole, "operator"))
          .some((defaultGrant) => defaultGrant.permissionKey === input.permissionKey)
      ) {
        return allow({
          action: input.action,
          reason: "allow_role_default",
          explanation: `Allowed by the ${membership.membershipRole ?? "operator"} membership role.`,
        });
      }
      if (
        input.principalType === "user"
        && input.permissionKey === "teams:create"
        && membership.membershipRole !== "viewer"
        && grantsForHumanRole(normalizeHumanRole(membership.membershipRole, "operator"))
          .some((defaultGrant) => defaultGrant.permissionKey === "teams:create")
      ) {
        const anyExplicitGrant = await db
          .select({ id: principalPermissionGrants.id })
          .from(principalPermissionGrants)
          .where(
            and(
              eq(principalPermissionGrants.companyId, input.companyId),
              eq(principalPermissionGrants.principalType, input.principalType),
              eq(principalPermissionGrants.principalId, input.principalId),
            ),
          )
          .limit(1);
        if (anyExplicitGrant.length === 0) {
          return allow({
            action: input.action,
            reason: "allow_role_default",
            explanation: `Allowed by the default ${membership.membershipRole ?? "operator"} membership role.`,
          });
        }
      }
      return deny({
        action: input.action,
        reason: "deny_missing_grant",
        explanation: `Missing permission: ${input.permissionKey}.`,
      });
    }

    if (
      !(await scopeAllows(db, input.companyId, grant.scope, input.scope, {
        requireStructuredScope: input.permissionKey === "tasks:assign_scope",
      }))
    ) {
      return deny({
        action: input.action,
        reason: "deny_scope",
        explanation: `Permission ${input.permissionKey} does not cover the requested scope.`,
        grant: {
          principalType: input.principalType,
          principalId: input.principalId,
          permissionKey: input.permissionKey,
          scope: grant.scope ?? null,
        },
      });
    }

    return allow({
      action: input.action,
      reason: "allow_explicit_grant",
      explanation: `Allowed by explicit grant ${input.permissionKey}.`,
      grant: {
        principalType: input.principalType,
        principalId: input.principalId,
        permissionKey: input.permissionKey,
        scope: grant.scope ?? null,
      },
    });
  }

  async function loadAgent(agentId: string, actor?: AuthorizationActor): Promise<AgentAuthorizationRow | null> {
    if (readSnapshot?.agents.has(agentId)) return readSnapshot.agents.get(agentId)!;
    const seeded = readSeededActorAgent(actor, db, agentId);
    if (seeded !== undefined) return seeded;
    return batchRead(`agent:${agentId}`, () =>
      readOncePerRequest(`agent:${agentId}`, () =>
        (supportsPreparedStatements(db)
          ? authorizationLoadAgentStatement(db).execute({ agentId })
          : db
            .select({
              id: agents.id,
              companyId: agents.companyId,
              role: agents.role,
              status: agents.status,
              reportsTo: agents.reportsTo,
              permissions: agents.permissions,
            })
            .from(agents)
            .where(eq(agents.id, agentId))
        ).then((rows) => rows[0] ?? null)));
  }

  async function loadProject(projectId: string): Promise<ProjectAuthorizationRow | null> {
    if (readSnapshot?.projects.has(projectId)) return readSnapshot.projects.get(projectId)!;
    return batchRead(`project:${projectId}`, () =>
      readOncePerRequest(`project:${projectId}`, () =>
        (supportsPreparedStatements(db)
          ? authorizationLoadProjectStatement(db).execute({ projectId })
          : db
            .select({
              id: projects.id,
              companyId: projects.companyId,
              executionWorkspacePolicy: projects.executionWorkspacePolicy,
            })
            .from(projects)
            .where(eq(projects.id, projectId))
        ).then((rows) => rows[0] ?? null)));
  }

  async function loadIssue(issueId: string): Promise<IssueAuthorizationRow | null> {
    if (readSnapshot?.issues.has(issueId)) return readSnapshot.issues.get(issueId)!;
    return batchRead(`issue:${issueId}`, () =>
      readOncePerRequest(`issue:${issueId}`, () =>
        (supportsPreparedStatements(db)
          ? authorizationLoadIssueStatement(db).execute({ issueId })
          : db
            .select({
              id: issues.id,
              companyId: issues.companyId,
              projectId: issues.projectId,
              parentId: issues.parentId,
              assigneeAgentId: issues.assigneeAgentId,
              assigneeUserId: issues.assigneeUserId,
              conversationAgentId: issues.conversationAgentId,
              conversationUserId: issues.conversationUserId,
              checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId,
              status: issues.status,
              executionPolicy: issues.executionPolicy,
              sourceTrust: issues.sourceTrust,
              originKind: issues.originKind,
              originId: issues.originId,
            })
            .from(issues)
            .where(eq(issues.id, issueId))
        ).then((rows) => rows[0] ?? null)));
  }

  async function loadRunPolicy(
    runId: string | null | undefined,
    companyId: string,
    agentId: string,
    actor?: AuthorizationActor,
  ) {
    if (!runId) return null;
    const extractPolicy = (row: { companyId: string; agentId: string; contextSnapshot: unknown } | null | undefined) => {
      if (!row || row.companyId !== companyId || row.agentId !== agentId) return null;
      const context = isPlainRecord(row.contextSnapshot) ? row.contextSnapshot : null;
      return isPlainRecord(context?.executionPolicy)
        ? { companyId: row.companyId, executionPolicy: context.executionPolicy }
        : null;
    };
    if (readSnapshot?.runs.has(runId)) return extractPolicy(readSnapshot.runs.get(runId));
    const seeded = readSeededActorRunPolicy(actor, db, runId, companyId, agentId);
    if (seeded !== undefined) return seeded;
    return batchRead(`run:${companyId}:${agentId}:${runId}`, () =>
      readOncePerRequest(`run:${companyId}:${agentId}:${runId}`, () =>
        (supportsPreparedStatements(db)
          ? authorizationLoadRunPolicyStatement(db).execute({ runId })
          : db
            .select({
              id: heartbeatRuns.id,
              companyId: heartbeatRuns.companyId,
              agentId: heartbeatRuns.agentId,
              contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object('executionPolicy', ${heartbeatRuns.contextSnapshot}->'executionPolicy')`,
            })
            .from(heartbeatRuns)
            .where(eq(heartbeatRuns.id, runId))
        ).then((rows) => extractPolicy(rows[0] ?? null))));
  }

  async function loadRunIssueId(runId: string | null | undefined, companyId: string, agentId: string) {
    if (!runId) return null;
    return batchRead(`run-issue:${companyId}:${agentId}:${runId}`, () =>
      readOncePerRequest(`run-issue:${companyId}:${agentId}:${runId}`, async () => {
        const row = await (supportsPreparedStatements(db)
          ? authorizationLoadRunIssueIdStatement(db).execute({ runId })
          : db
            .select({
              issueId: heartbeatRuns.issueId,
              companyId: heartbeatRuns.companyId,
              agentId: heartbeatRuns.agentId,
              contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object('issueId', ${heartbeatRuns.contextSnapshot}->'issueId', 'taskId', ${heartbeatRuns.contextSnapshot}->'taskId')`,
            })
            .from(heartbeatRuns)
            .where(eq(heartbeatRuns.id, runId))
        ).then((rows) => rows[0] ?? null);
        if (!row || row.companyId !== companyId || row.agentId !== agentId) return null;
        const context = isPlainRecord(row.contextSnapshot) ? row.contextSnapshot : null;
        const issueId = row.issueId ?? (typeof context?.issueId === "string"
          ? context.issueId.trim()
          : typeof context?.taskId === "string"
            ? context.taskId.trim()
            : "");
        return issueId || null;
      }));
  }

  async function isDirectParentReportTarget(input: {
    actor: AuthorizationActor;
    actorAgentId: string;
    companyId: string;
    resource: AuthorizationResource;
  }) {
    if (input.resource.type !== "issue" || !input.resource.issueId) return false;
    const runIssueId = await loadRunIssueId(input.actor.runId, input.companyId, input.actorAgentId);
    if (!runIssueId || runIssueId === input.resource.issueId) return false;
    const runIssue = await loadIssue(runIssueId);
    return Boolean(
      runIssue &&
      runIssue.companyId === input.companyId &&
      runIssue.assigneeAgentId === input.actorAgentId &&
      runIssue.checkoutRunId === input.actor.runId &&
      runIssue.parentId === input.resource.issueId,
    );
  }

  async function loadProjectAuthorizationPolicy(companyId: string, projectId: string) {
    const row = await loadProject(projectId);
    return readPolicyObject(row && row.companyId === companyId ? row.executionWorkspacePolicy : null, "authorizationPolicy");
  }

  async function loadIssueAuthorizationPolicy(companyId: string, issueId: string) {
    const row = await loadIssue(issueId);
    return readPolicyObject(row && row.companyId === companyId ? row.executionPolicy : null, "authorizationPolicy");
  }

  async function loadResourceContext(resource: AuthorizationResource) {
    const issue = (resource.type === "issue" || resource.type === "connection_management") && resource.issueId ? await loadIssue(resource.issueId) : null;
    const projectId =
      resource.type === "issue" || resource.type === "connection_management"
        ? issue?.projectId ?? resource.projectId ?? null
        : resource.type === "project"
          ? resource.projectId ?? null
          : null;
    const project = projectId ? await loadProject(projectId) : null;
    return { issue, project };
  }

  async function resolveActorTrust(input: {
    actorAgent: AgentAuthorizationRow;
    actor: AuthorizationActor;
    companyId: string;
    resource: AuthorizationResource;
  }): Promise<TrustPresetResolution> {
    const runIssueId = input.resource.type === "connection_management"
      ? await loadRunIssueId(input.actor.runId, input.companyId, input.actorAgent.id)
      : null;
    const { issue, project } = await loadResourceContext(runIssueId
      ? { type: "issue", companyId: input.companyId, issueId: runIssueId }
      : input.resource);
    const run = await loadRunPolicy(input.actor.runId, input.companyId, input.actorAgent.id, input.actor);
    const teamBoundary = isAgentLowTrustPreset(input.companyId, input.actorAgent.permissions)
      ? await batchRead(`team_boundary:${input.companyId}:${input.actorAgent.id}`, () =>
          loadTeamDerivedLowTrustBoundary(db, {
            companyId: input.companyId,
            agentId: input.actorAgent.id,
          }),
        )
      : null;
    const resolution = resolveCoreTrustPreset({
      companyId: input.companyId,
      agent: input.actorAgent,
      project,
      issue,
      run,
      teamBoundary,
    });
    if (!input.actor.runId || resolution.kind !== "low_trust_review") return resolution;
    const retained = readSnapshot?.runs.get(input.actor.runId);
    if (retained?.humanDirectedIssueId !== undefined && retained.companyId === input.companyId &&
      retained.agentId === input.actorAgent.id && resolution.boundary.companyId === input.companyId) {
      return retained.humanDirectedIssueId ? { ...resolution, humanDirectedIssueId: retained.humanDirectedIssueId } : resolution;
    }
    return withHumanDirectedWork(db, resolution, {
      companyId: input.companyId, agentId: input.actorAgent.id, runId: input.actor.runId,
    });
  }

  async function issueIdIsDescendantOf(issueId: string, rootIssueId: string, companyId: string) {
    const rows = await db.execute(sql`
      WITH RECURSIVE ancestors(id, parent_id, depth) AS (
        SELECT id, parent_id, 0
        FROM issues
        WHERE company_id = ${companyId}
          AND id = ${issueId}
        UNION ALL
        SELECT parent.id, parent.parent_id, ancestors.depth + 1
        FROM issues parent
        JOIN ancestors ON parent.id = ancestors.parent_id
        WHERE parent.company_id = ${companyId}
          AND ancestors.depth < ${LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH - 1}
      )
      SELECT EXISTS(SELECT 1 FROM ancestors WHERE id = ${rootIssueId}) AS is_descendant
    `);
    const first = Array.isArray(rows) ? rows[0] : null;
    return Boolean(
      first &&
        typeof first === "object" &&
        (first as Record<string, unknown>).is_descendant === true,
    );
  }

  async function issueIdIsPrivateDescendantOfAny(
    issueId: string,
    ancestorIds: readonly string[],
    companyId: string,
  ) {
    const uniqueAncestorIds = [...new Set(ancestorIds.filter(Boolean))];
    if (uniqueAncestorIds.length === 0) return false;
    const rows = await db.execute(sql`
      WITH RECURSIVE ancestors(id, parent_id, privacy_parent_issue_id, depth) AS (
        SELECT id, parent_id, privacy_parent_issue_id, 0
        FROM issues
        WHERE company_id = ${companyId}
          AND id = ${issueId}
          AND (visibility = 'private' OR privacy_root_issue_id IS NOT NULL)
        UNION ALL
        SELECT parent.id, parent.parent_id, parent.privacy_parent_issue_id, ancestors.depth + 1
        FROM issues parent
        JOIN ancestors
          ON parent.id = COALESCE(ancestors.privacy_parent_issue_id, ancestors.parent_id)
        WHERE parent.company_id = ${companyId}
          AND (parent.visibility = 'private' OR parent.privacy_root_issue_id IS NOT NULL)
          AND ancestors.depth < ${LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH - 1}
      )
      SELECT EXISTS(
        SELECT 1 FROM ancestors
        WHERE id = ANY(${sql.param(uniqueAncestorIds)}::uuid[])
      ) AS is_descendant
    `);
    const first = Array.isArray(rows) ? rows[0] : null;
    return Boolean(
      first &&
        typeof first === "object" &&
        (first as Record<string, unknown>).is_descendant === true,
    );
  }

  async function issueResourceWithinLowTrustBoundary(
    boundary: LowTrustBoundaryWithCompany,
    resource: Extract<AuthorizationResource, { type: "issue" }>,
  ) {
    const issue = resource.issueId ? await loadIssue(resource.issueId) : null;
    const candidate = {
      companyId: resource.companyId,
      id: issue?.id ?? resource.issueId ?? null,
      projectId: issue?.projectId ?? resource.projectId ?? null,
    };
    if (isIssueWithinLowTrustBoundary(boundary, candidate)) return true;
    if (candidate.id && boundary.rootIssueId) {
      if (await issueIdIsDescendantOf(candidate.id, boundary.rootIssueId, boundary.companyId)) {
        return true;
      }
    }
    if (candidate.id && boundary.issueIds?.length) {
      if (await issueIdIsPrivateDescendantOfAny(candidate.id, boundary.issueIds, boundary.companyId)) {
        return true;
      }
    }
    if (!resource.parentIssueId) return false;
    const parent = await loadIssue(resource.parentIssueId);
    if (!parent || parent.companyId !== boundary.companyId) return false;
    if (boundary.rootIssueId) {
      // Root ancestry permits decomposition, not selection of an unrelated
      // project. Projectless children remain possible for projectless roots.
      if (candidate.projectId && !await projectWithinLowTrustBoundary(boundary, candidate.projectId)) return false;
      if (
        parent.id === boundary.rootIssueId ||
        await issueIdIsDescendantOf(parent.id, boundary.rootIssueId, boundary.companyId)
      ) {
        return true;
      }
    }
    if (boundary.issueIds?.length) {
      if (
        candidate.projectId &&
        candidate.projectId !== parent.projectId &&
        !(await projectWithinLowTrustBoundary(boundary, candidate.projectId))
      ) {
        return false;
      }
      return (
        boundary.issueIds.includes(parent.id) ||
        issueIdIsPrivateDescendantOfAny(parent.id, boundary.issueIds, boundary.companyId)
      );
    }
    return false;
  }

  async function projectWithinLowTrustBoundary(
    boundary: LowTrustBoundaryWithCompany,
    projectId: string | null | undefined,
  ) {
    if (!projectId) return false;
    if (boundary.projectIds?.includes(projectId)) return true;
    if (!boundary.rootIssueId) return false;
    const rootIssue = await loadIssue(boundary.rootIssueId);
    return rootIssue?.companyId === boundary.companyId && rootIssue.projectId === projectId;
  }

  function agentWithinLowTrustBoundary(
    boundary: LowTrustBoundaryWithCompany,
    actorAgentId: string,
    targetAgentId: string | null | undefined,
  ) {
    if (!targetAgentId) return false;
    return targetAgentId === actorAgentId || Boolean(boundary.allowedAgentIds?.includes(targetAgentId));
  }

  async function decideLowTrustAccess(input: {
    actorAgentId: string;
    actor: AuthorizationActor;
    action: AuthorizationAction;
    resource: AuthorizationResource;
    resolution: TrustPresetResolution;
    directParentReportTarget: boolean;
  }): Promise<AuthorizationDecision | null> {
    if (input.resolution.kind === "standard") return null;
    if (input.resolution.kind === "denied") {
      return deny({
        action: input.action,
        reason: "deny_policy_restricted",
        explanation: input.resolution.detail,
      });
    }

    const boundary = input.resolution.boundary;
    const lowTrustDeny = (explanation: string) =>
      deny({
        action: input.action,
        reason: "deny_low_trust_boundary",
        explanation,
      });
    const lowTrustAllow = (explanation: string) =>
      allow({
        action: input.action,
        reason: "allow_low_trust_boundary",
        explanation,
      });

    if (input.action === "agent_instructions:update") {
      if (input.resource.type === "agent" && input.resource.agentId === input.actorAgentId &&
          await hasOwnerChatInstructionAuthority(db, {
            companyId: boundary.companyId,
            agentId: input.actorAgentId,
            runId: input.actor.runId,
            userId: input.actor.onBehalfOfUserId,
          })) {
        // Continue through self-instruction permissions, explicit protected
        // change restrictions, and the responsible user's current edit access.
        return null;
      }
      return lowTrustDeny(
        "This low-trust run cannot change persistent agent instructions, including AGENTS.md. Self-edits require a direct message in the authorized user's chat with this agent. Outside-triggered work and subtasks do not inherit that authority; ask the authorized user to request the edit in their chat or apply it directly.",
      );
    }

    if (
      isConnectionManagementAction(input.action) ||
      input.action === "company_scope:read" ||
      // Agent creation is a company-wide privileged action. The default-on
      // canCreateAgents flag must never reach the legacy creator allow when
      // the effective execution context (agent, project, issue, or run
      // policy) resolves to low trust.
      input.action === "agents:create" ||
      input.action === "teams:create" ||
      input.action === "decision_queue:manage" ||
      input.action === "decision_queue:read" ||
      input.action === "decision_triage:manage" ||
      input.action === "goal:read" ||
      input.action === "goal:manage" ||
      input.action === "agent_config:read" ||
      input.action === "agent_config:update" ||
      input.action === "skill_config:update" ||
      input.action === "inbox:manage" ||
      input.action === "runtime:manage" ||
      input.action === "secrets:read" ||
      input.action === "secrets:propose"
    ) {
      return lowTrustDeny(
        `${LOW_TRUST_REVIEW_PRESET} agents cannot use company-wide or privileged ${input.action} APIs by default.`,
      );
    }

    if (input.action === "agent:read" || input.action === "agent:wake") {
      if (input.resource.type !== "agent") {
        return lowTrustDeny("Low-trust agent action is missing an agent resource.");
      }
      return agentWithinLowTrustBoundary(boundary, input.actorAgentId, input.resource.agentId)
        ? lowTrustAllow("Allowed inside the low-trust agent boundary.")
        : lowTrustDeny("Agent is outside this low-trust boundary.");
    }

    if (input.action === "project:read") {
      const projectId =
        input.resource.type === "issue"
          ? input.resource.projectId
          : input.resource.type === "project"
            ? input.resource.projectId
            : null;
      return await projectWithinLowTrustBoundary(boundary, projectId)
        ? lowTrustAllow("Allowed inside the low-trust project boundary.")
        : lowTrustDeny("Project is outside this low-trust boundary.");
    }

    if (input.action === "issue:comment" || input.action === "issue:read" || input.action === "issue:mutate") {
      if (input.resource.type !== "issue") {
        return lowTrustDeny("Low-trust issue access is missing an issue resource.");
      }
      if (input.resolution.humanDirectedIssueId && input.resource.companyId === boundary.companyId &&
          input.resource.issueId === input.resolution.humanDirectedIssueId) {
        return lowTrustAllow("Allowed on the exact task directed by an authenticated human.");
      }
      if (input.resource.issueId) {
        const targetIssue = await loadIssue(input.resource.issueId);
        if (
          targetIssue &&
          targetIssue.companyId === boundary.companyId &&
          targetIssue.conversationAgentId === input.actorAgentId &&
          Boolean(targetIssue.conversationUserId) &&
          (!input.actor.onBehalfOfUserId || targetIssue.conversationUserId === input.actor.onBehalfOfUserId)
        ) {
          return lowTrustAllow("Allowed on the actor's own agent conversation.");
        }
      }
      if (input.action === "issue:comment" && input.directParentReportTarget) {
        if (
          input.resource.issueId &&
          await agentHasMentionGrantOnIssue({
            action: input.action,
            companyId: boundary.companyId,
            issueId: input.resource.issueId,
            issueAssigneeAgentId: input.resource.assigneeAgentId ?? null,
            actorAgentId: input.actorAgentId,
          })
        ) {
          return allowIssueMentionGrant(input.action);
        }
        return lowTrustDeny("Direct-parent report comments are disabled for low-trust review runs.");
      }
      if (await issueResourceWithinLowTrustBoundary(boundary, input.resource)) {
        return lowTrustAllow("Allowed inside the low-trust issue boundary.");
      }
      if (
        input.action !== "issue:mutate" &&
        input.resource.issueId &&
        await agentHasMentionGrantOnIssue({
          action: input.action,
          companyId: boundary.companyId,
          issueId: input.resource.issueId,
          issueAssigneeAgentId: input.resource.assigneeAgentId ?? null,
          actorAgentId: input.actorAgentId,
        })
      ) {
        return allowIssueMentionGrant(input.action);
      }
      return lowTrustDeny("Issue is outside this low-trust boundary.");
    }

    if (input.action === "project:write_workspace") {
      return lowTrustDeny("Low-trust agents cannot modify project workspaces.");
    }

    if (input.action === "tasks:assign") {
      if (input.resource.type !== "issue") {
        return lowTrustDeny("Low-trust task assignment is missing an issue resource.");
      }
      if (!(await issueResourceWithinLowTrustBoundary(boundary, input.resource))) {
        return lowTrustDeny("Task target is outside this low-trust boundary.");
      }
      if (input.resource.assigneeUserId) {
        return lowTrustDeny("Low-trust agents cannot assign work to users.");
      }
      if (
        input.resource.assigneeAgentId &&
        !agentWithinLowTrustBoundary(boundary, input.actorAgentId, input.resource.assigneeAgentId)
      ) {
        return lowTrustDeny("Assignee agent is outside this low-trust boundary.");
      }
      return null;
    }

    return null;
  }

  function taskBridgeScopeIds(
    scope: TaskBridgeAgentKeyScope,
    singularKey: "projectId" | "parentIssueId",
    pluralKey: "projectIds" | "parentIssueIds",
  ) {
    return [
      ...(typeof scope[singularKey] === "string" ? [scope[singularKey]] : []),
      ...(Array.isArray(scope[pluralKey]) ? scope[pluralKey] : []),
    ].filter((value): value is string => typeof value === "string" && value.length > 0);
  }

  async function parentIssueMatchesTaskBridgeBoundary(
    parentIssueId: string | null | undefined,
    companyId: string,
    allowedParentIssueIds: string[],
  ) {
    if (!parentIssueId || allowedParentIssueIds.length === 0) return false;
    if (allowedParentIssueIds.includes(parentIssueId)) return true;
    for (const rootIssueId of allowedParentIssueIds) {
      if (await issueIdIsDescendantOf(parentIssueId, rootIssueId, companyId)) return true;
    }
    return false;
  }

  async function issueMatchesTaskBridgeCreateBoundary(
    scope: TaskBridgeAgentKeyScope,
    resource: Extract<AuthorizationResource, { type: "issue" }>,
  ) {
    const allowedProjectIds = taskBridgeScopeIds(scope, "projectId", "projectIds");
    const allowedParentIssueIds = taskBridgeScopeIds(scope, "parentIssueId", "parentIssueIds");
    if (resource.projectId && allowedProjectIds.includes(resource.projectId)) return true;
    if (await parentIssueMatchesTaskBridgeBoundary(resource.parentIssueId, resource.companyId, allowedParentIssueIds)) {
      return true;
    }
    if (resource.parentIssueId && allowedProjectIds.length > 0) {
      const parent = await loadIssue(resource.parentIssueId);
      if (parent?.companyId === resource.companyId && parent.projectId && allowedProjectIds.includes(parent.projectId)) {
        return true;
      }
    }
    return false;
  }

  async function issueMatchesTaskBridgeWriteBoundary(input: {
    actorAgentId: string;
    keyId: string;
    resource: Extract<AuthorizationResource, { type: "issue" }>;
  }) {
    const issue = input.resource.issueId ? await loadIssue(input.resource.issueId) : null;
    const assigneeAgentId = issue?.assigneeAgentId ?? input.resource.assigneeAgentId ?? null;
    if (assigneeAgentId === input.actorAgentId) return true;
    const originKind = issue?.originKind ?? input.resource.originKind ?? null;
    const originId = issue?.originId ?? input.resource.originId ?? null;
    return originKind === "task_bridge" && originId === input.keyId;
  }

  async function decideTaskBridgeAccess(input: {
    actorAgentId: string;
    action: AuthorizationAction;
    resource: AuthorizationResource;
    scope: TaskBridgeAgentKeyScope;
    keyId: string;
  }): Promise<AuthorizationDecision | null> {
    const denyBridge = (explanation: string) =>
      deny({
        action: input.action,
        reason: "deny_scope",
        explanation,
      });
    const allowBridge = (explanation: string) =>
      allow({
        action: input.action,
        reason: "allow_explicit_grant",
        explanation,
      });

    if (
      input.action === "company_scope:read" ||
      input.action === "decision_queue:manage" ||
      input.action === "decision_queue:read" ||
      input.action === "decision_triage:manage" ||
      input.action === "goal:read" ||
      input.action === "goal:manage" ||
      input.action === "agent:read" ||
      input.action === "agent:wake" ||
      input.action === "project:read" ||
      input.action === "project:write_workspace" ||
      input.action === "runtime:manage" ||
      input.action === "secrets:read" ||
      input.action === "secrets:propose"
    ) {
      return denyBridge("Task bridge keys cannot use company-wide, peer-agent, project, runtime, or secret APIs.");
    }

    if (input.action === "tasks:assign") {
      if (input.resource.type !== "issue") {
        return denyBridge("Task bridge assignment requires an issue resource.");
      }
      if (!(await issueMatchesTaskBridgeCreateBoundary(input.scope, input.resource))) {
        return denyBridge("Task bridge key is outside its approved parent or project boundary.");
      }
      if (input.resource.assigneeUserId) {
        return denyBridge("Task bridge keys cannot assign work to users.");
      }
      const allowedAssigneeAgentIds = input.scope.allowedAssigneeAgentIds ?? [];
      if (
        input.resource.assigneeAgentId &&
        input.resource.assigneeAgentId !== input.actorAgentId &&
        !allowedAssigneeAgentIds.includes(input.resource.assigneeAgentId)
      ) {
        return denyBridge("Task bridge key cannot assign work to that agent.");
      }
      return allowBridge("Allowed by task bridge create boundary.");
    }

    if (input.action === "issue:read" || input.action === "issue:comment" || input.action === "issue:mutate") {
      if (input.resource.type !== "issue") {
        return denyBridge("Task bridge issue access requires an issue resource.");
      }
      return await issueMatchesTaskBridgeWriteBoundary({
        actorAgentId: input.actorAgentId,
        keyId: input.keyId,
        resource: input.resource,
      })
        ? allowBridge("Allowed for bridge-created or assigned issue.")
        : denyBridge("Task bridge key can only access assigned or bridge-created issues.");
    }

    return denyBridge("Task bridge key cannot use this API action.");
  }

  function decideSkillTestAccess(input: {
    action: AuthorizationAction;
    resource: AuthorizationResource;
    scope: SkillTestAgentKeyScope;
  }): AuthorizationDecision | null {
    const denySkillTest = (explanation: string) =>
      deny({
        action: input.action,
        reason: "deny_scope",
        explanation,
      });
    const allowSkillTest = (explanation: string) =>
      allow({
        action: input.action,
        reason: "allow_explicit_grant",
        explanation,
      });

    if (
      input.action === "company_scope:read" ||
      input.action === "decision_queue:manage" ||
      input.action === "decision_queue:read" ||
      input.action === "decision_triage:manage" ||
      input.action === "goal:read" ||
      input.action === "goal:manage" ||
      input.action === "agent:read" ||
      input.action === "agent:wake" ||
      input.action === "project:read" ||
      input.action === "project:write_workspace" ||
      input.action === "runtime:manage" ||
      input.action === "secrets:read" ||
      input.action === "secrets:propose" ||
      input.action === "tasks:assign"
    ) {
      return denySkillTest("Skill-test run tokens cannot use company-wide, peer-agent, project, runtime, secret, or task-create APIs.");
    }

    if (input.action === "issue:read" || input.action === "issue:comment" || input.action === "issue:mutate") {
      if (input.resource.type !== "issue") {
        return denySkillTest("Skill-test issue access requires an issue resource.");
      }
      return input.resource.issueId === input.scope.issueId
        ? allowSkillTest("Allowed for the scoped skill-test issue.")
        : denySkillTest("Skill-test run token can only access its own harness issue.");
    }

    return denySkillTest("Skill-test run token cannot use this API action.");
  }

  async function assignmentTargetIsInCompany(resource: AuthorizationResource) {
    if (resource.type !== "issue") return true;
    if (resource.assigneeAgentId) {
      const target = await loadAgent(resource.assigneeAgentId);
      return Boolean(
        target &&
        target.companyId === resource.companyId &&
        isSimpleAssignableAgentStatus(target.status),
      );
    }
    if (resource.assigneeUserId) {
      return Boolean(await getActiveMembership(resource.companyId, "user", resource.assigneeUserId));
    }
    return true;
  }

  async function assignmentPolicyEffect(resource: AuthorizationResource): Promise<AssignmentPolicyEffect> {
    if (resource.type !== "issue") return { kind: "none" };

    const checks: Array<Promise<AssignmentPolicyEffect>> = [];
    if (resource.assigneeAgentId) {
      checks.push(
        loadAgent(resource.assigneeAgentId).then((agent) =>
          evaluateAuthorizationPolicyForAssignment(
            readPolicyObject(agent?.permissions, "authorizationPolicy"),
            "Target agent",
          ),
        ),
      );
    }
    if (resource.projectId) {
      checks.push(
        loadProjectAuthorizationPolicy(resource.companyId, resource.projectId).then((policy) =>
          evaluateAuthorizationPolicyForAssignment(policy, "Target project"),
        ),
      );
    }
    if (resource.issueId) {
      checks.push(
        loadIssueAuthorizationPolicy(resource.companyId, resource.issueId).then((policy) =>
          evaluateAuthorizationPolicyForAssignment(policy, "Target issue"),
        ),
      );
    }
    if (resource.parentIssueId && resource.parentIssueId !== resource.issueId) {
      checks.push(
        loadIssueAuthorizationPolicy(resource.companyId, resource.parentIssueId).then((policy) =>
          evaluateAuthorizationPolicyForAssignment(policy, "Parent issue"),
        ),
      );
    }
    if (checks.length === 0) return { kind: "none" };

    const effects = await Promise.all(checks);
    return (
      effects.find((effect) => effect.kind === "unknown") ??
      effects.find((effect) => effect.kind === "blocked") ??
      effects.find((effect) => effect.kind === "restricted") ??
      { kind: "none" }
    );
  }

  async function isManagerOf(companyId: string, managerAgentId: string, assigneeAgentId: string) {
    return isAgentInSubtree(db, companyId, managerAgentId, assigneeAgentId);
  }

  function commentAuthorCanGrantIssueMention(input: {
    mentionedAgentId: string;
    issueAssigneeAgentId: string | null;
    authorAgentId: string | null;
    authorUserId: string | null;
    activeAuthorUserIds: Set<string>;
  }) {
    if (input.authorAgentId) {
      if (input.authorAgentId === input.mentionedAgentId) return false;
      return input.issueAssigneeAgentId === input.authorAgentId;
    }
    if (input.authorUserId) {
      return input.activeAuthorUserIds.has(input.authorUserId);
    }
    return false;
  }

  async function agentHasMentionGrantOnIssue(input: {
    action: AuthorizationAction;
    companyId: string;
    issueId: string;
    issueAssigneeAgentId: string | null;
    actorAgentId: string;
  }) {
    const rows = await db
      .select({
        id: issueComments.id,
        body: issueComments.body,
        authorAgentId: issueComments.authorAgentId,
        authorUserId: issueComments.authorUserId,
      })
      .from(issueComments)
      .where(and(
        eq(issueComments.companyId, input.companyId),
        eq(issueComments.issueId, input.issueId),
        isNull(issueComments.deletedAt),
        sql`${issueComments.body} LIKE ${"%agent://" + input.actorAgentId + "%"}`,
      ));

    const mentionRows = rows.filter((row) => extractAgentMentionIds(row.body).includes(input.actorAgentId));
    const authorUserIds = [...new Set(mentionRows.flatMap((row) => row.authorUserId ? [row.authorUserId] : []))];
    const activeAuthorUserIds = new Set(
      authorUserIds.length === 0
        ? []
        : await db
          .select({ principalId: companyMemberships.principalId })
          .from(companyMemberships)
          .where(and(
            eq(companyMemberships.companyId, input.companyId),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.status, "active"),
            inArray(companyMemberships.principalId, authorUserIds),
          ))
          .then((memberships) => memberships.map((membership) => membership.principalId)),
    );

    for (const row of mentionRows) {
      const authorCanGrant = commentAuthorCanGrantIssueMention({
        mentionedAgentId: input.actorAgentId,
        issueAssigneeAgentId: input.issueAssigneeAgentId,
        authorAgentId: row.authorAgentId,
        authorUserId: row.authorUserId,
        activeAuthorUserIds,
      });
      if (authorCanGrant) {
        logger.info({
          actorAgentId: input.actorAgentId,
          issueId: input.issueId,
          companyId: input.companyId,
          commentId: row.id,
          grantedAction: input.action,
          grant: "issue_mention_comment",
        }, "authorized issue mention-scoped comment grant");
        return true;
      }
    }
    return false;
  }

  function allowIssueMentionGrant(action: AuthorizationAction): AuthorizationDecision {
    return allow({
      action,
      reason: "allow_issue_mention_grant",
      explanation: "Allowed by a mention-scoped issue comment grant.",
    });
  }

  async function decideBase(input: {
    actor: AuthorizationActor;
    action: AuthorizationAction;
    resource: AuthorizationResource;
    scope?: Record<string, unknown> | null;
  }): Promise<AuthorizationDecision> {
    const permissionKey = permissionForAction(input.action);
    const companyId = companyIdForResource(input.resource);
    if (input.action === "project:write_workspace" && (input.resource.type !== "issue" || !input.resource.projectId)) {
      return deny({ action: input.action, reason: "deny_unsupported_action", explanation: "Workspace writes require a source project and task context." });
    }
    const taskAssignmentAction = input.action === "tasks:assign" || input.action === "project:write_workspace";
    const requestedAssignmentPolicy = () => input.action === "project:write_workspace" && input.resource.type === "issue"
      ? loadProjectAuthorizationPolicy(companyId, input.resource.projectId!).then(policy => evaluateAuthorizationPolicyForAssignment(policy, "Target project"))
      : assignmentPolicyEffect(input.resource);

    /**
     * Shared default-open decision for issue write-influence channels.
     *
     * Keep visibility structurally upstream of every standard-trust write so
     * future visibility scoping can be implemented in issue:read without
     * recreating per-action scope checks. The responsible-user ceiling remains
     * in decide(), after this base decision.
     */
    async function decideVisibleIssueWrite(): Promise<AuthorizationDecision> {
      let visibilityResource: AuthorizationResource = input.resource;

      // New-child assignment decisions identify the issue being influenced by
      // parentIssueId. Resolve that parent into the same resource shape used by
      // issue:read so child-create and assign share the visibility hook.
      if (
        input.resource.type === "issue" &&
        !input.resource.issueId &&
        input.resource.parentIssueId
      ) {
        const parent = await loadIssue(input.resource.parentIssueId);
        if (!parent || parent.companyId !== companyId) {
          return deny({
            action: input.action,
            reason: "deny_company_boundary",
            explanation: "The issue write target is not visible in this company.",
          });
        }
        visibilityResource = {
          type: "issue",
          companyId: parent.companyId,
          issueId: parent.id,
          projectId: parent.projectId,
          parentIssueId: parent.parentId,
          assigneeAgentId: parent.assigneeAgentId,
          assigneeUserId: parent.assigneeUserId,
          originKind: parent.originKind,
          originId: parent.originId,
          status: parent.status,
        };
      }

      const visibilityDecision = visibilityResource.type === "issue" && visibilityResource.issueId
        ? await decideBase({
            actor: input.actor,
            action: "issue:read",
            resource: visibilityResource,
            scope: input.scope,
          })
        : await decideBase({
            actor: input.actor,
            action: "company_scope:read",
            resource: { type: "company", companyId },
            scope: input.scope,
          });

      if (!visibilityDecision.allowed) {
        return {
          ...visibilityDecision,
          action: input.action,
          explanation: `Issue write denied because the target is not visible: ${visibilityDecision.explanation}`,
        };
      }

      return allow({
        action: input.action,
        reason: "allow_visible_issue_write",
        explanation: "Allowed by the shared default-open visible-issue write rule.",
      });
    }

    async function decideWithTaskAssignmentGrants(
      principalType: PrincipalType,
      principalId: string,
    ): Promise<AuthorizationDecision> {
      const broadDecision = await decidePrincipalGrant({
        companyId,
        principalType,
        principalId,
        action: input.action,
        permissionKey: "tasks:assign",
        scope: input.scope,
      });
      if (broadDecision.allowed || broadDecision.reason === "deny_missing_membership") return broadDecision;
      const scopedDecision = await decidePrincipalGrant({
        companyId,
        principalType,
        principalId,
        action: input.action,
        permissionKey: "tasks:assign_scope",
        scope: input.scope,
      });
      if (scopedDecision.allowed || broadDecision.reason === "deny_missing_grant") return scopedDecision;
      return broadDecision;
    }

    async function decideWithAgentConfigReadGrant(
      principalType: PrincipalType,
      principalId: string,
    ): Promise<AuthorizationDecision> {
      let denied: AuthorizationDecision | null = null;
      for (const permissionKey of ["agents:read", "agents:configure", "agents:suggest-changes"] as const) {
        const decision = await decidePrincipalGrant({
          companyId,
          principalType,
          principalId,
          action: input.action,
          permissionKey,
          scope: input.scope,
        });
        if (decision.allowed || decision.reason === "deny_missing_membership") return decision;
        if (!denied || decision.reason === "deny_scope") denied = decision;
      }
      return denied!;
    }

    async function decideWithProtectedChangeGrants(
      principalType: PrincipalType,
      principalId: string,
      keys: { direct: PermissionKey; suggest: PermissionKey },
      scope: Record<string, unknown> | null | undefined = input.scope,
    ): Promise<AuthorizationDecision> {
      const directDecision = await decidePrincipalGrant({
        companyId,
        principalType,
        principalId,
        action: input.action,
        permissionKey: keys.direct,
        scope,
      });
      if (directDecision.allowed) {
        return allow({
          action: input.action,
          reason: "allow_direct_change",
          explanation: `Allowed by direct change permission ${keys.direct}.`,
          grant: directDecision.grant,
        });
      }
      if (directDecision.reason === "deny_missing_membership") return directDecision;

      const suggestDecision = await decidePrincipalGrant({
        companyId,
        principalType,
        principalId,
        action: input.action,
        permissionKey: keys.suggest,
        scope,
      });
      if (suggestDecision.allowed) {
        if (scopeBoolean(scope, "consentedChange")) {
          return allow({
            action: input.action,
            reason: "allow_consented_change",
            explanation: `Allowed by suggest permission ${keys.suggest} after accepted change consent.`,
            grant: suggestDecision.grant,
          });
        }
        return deny({
          action: input.action,
          reason: "deny_missing_consent",
          explanation: `Permission ${keys.suggest} requires accepted change consent before applying this mutation.`,
          grant: suggestDecision.grant,
        });
      }
      if (suggestDecision.reason === "deny_missing_membership") return suggestDecision;
      if (directDecision.reason === "deny_scope") return directDecision;
      if (suggestDecision.reason === "deny_scope") return suggestDecision;

      return deny({
        action: input.action,
        reason: "deny_no_grant",
        explanation: `Missing permission: ${keys.direct} or ${keys.suggest}.`,
      });
    }

    async function denyForAssignmentPolicyIfNeeded(
      policyEffect: AssignmentPolicyEffect,
    ): Promise<AuthorizationDecision | null> {
      if (policyEffect.kind === "none" || policyEffect.kind === "restricted") return null;
      return deny({
        action: input.action,
        reason: "deny_policy_restricted",
        explanation: policyEffect.explanation,
      });
    }

    function denyRestrictedAssignmentPolicy(policyEffect: AssignmentPolicyEffect): AuthorizationDecision {
      return deny({
        action: input.action,
        reason: "deny_policy_restricted",
        explanation:
          policyEffect.kind === "restricted"
            ? policyEffect.explanation
            : "Restrictive authorization policy blocks simple company-wide task assignment.",
      });
    }

    if (input.actor.type === "none") {
      return deny({
        action: input.action,
        reason: "deny_unauthenticated",
        explanation: "Authentication required.",
      });
    }

    if (input.action === "attention:route" && input.actor.type !== "board") {
      return deny({ action: input.action, reason: "deny_unsupported_action",
        explanation: "Only a human routing administrator can reroute another person's request." });
    }

    if ((input.action === "company:delete" || input.action === "company:archive") && input.actor.type !== "board") {
      return deny({ action: input.action, reason: "deny_unsupported_action",
        explanation: "Only a person can archive, restore or delete an organization." });
    }

    if (input.action === "runtime:confirm_owner_stop" && input.actor.type !== "board") {
      return deny({ action: input.action, reason: "deny_unsupported_action",
        explanation: "Only a deployment administrator can confirm a workspace controller has stopped." });
    }

    if (input.actor.type === "board") {
      let taskAssignmentPolicyEffect: AssignmentPolicyEffect | null = null;
      if (input.actor.source === "local_implicit") {
        return allow({
          action: input.action,
          reason: "allow_local_board",
          explanation: "Allowed because the actor is the local user account.",
        });
      }
      // MCP grants always use their explicitly consented company membership,
      // even when the consenting person is an instance administrator.
      // A cloud_tenant actor's computed `isInstanceAdmin` flag is trusted: it
      // can only be set by the attested trusted-header resolver (stack owner +
      // `enableOwnerInstanceAdmin`). The `instance_user_roles` DB lookup stays
      // excluded for cloud_tenant actors, so a stale or hand-inserted
      // instance_admin row left behind by deployments that ran the
      // pre-hardening cloud_tenant path still elevates nothing.
      if (
        !input.actor.ignoreInstanceAdmin && input.actor.source !== "mcp_oauth" &&
        (input.actor.isInstanceAdmin ||
          (input.actor.source !== "cloud_tenant" && await isInstanceAdmin(input.actor.userId)))
      ) {
        return allow({
          action: input.action,
          reason: "allow_instance_admin",
          explanation: "Allowed because the actor is an instance admin.",
        });
      }
      if (input.action === "attention:route") {
        const membership = await getActiveMembership(companyId, "user", input.actor.userId ?? "");
        if (membership?.membershipRole === "owner" || membership?.membershipRole === "admin") {
          return allow({ action: input.action, reason: "allow_role_default",
            explanation: "Allowed by the active company owner or administrator role." });
        }
        return deny({ action: input.action, reason: "deny_missing_grant",
          explanation: "Only a company owner, company administrator, or instance administrator can reroute another person's request." });
      }
      // Deleting is permanent, so it needs the owner role. Archiving can be undone.
      if (input.action === "company:delete" || input.action === "company:archive") {
        const membership = await getActiveMembership(companyId, "user", input.actor.userId ?? "");
        const deleting = input.action === "company:delete";
        if (membership?.membershipRole === "owner" || (!deleting && membership?.membershipRole === "admin")) {
          return allow({ action: input.action, reason: "allow_role_default",
            explanation: "Allowed by the active company role." });
        }
        return deny({ action: input.action, reason: "deny_missing_grant",
          explanation: deleting
            ? "Only an organization owner can delete this organization."
            : "Only an organization owner or admin can archive or restore this organization." });
      }
      if (input.action === "runtime:confirm_owner_stop") {
        const membership = await getActiveMembership(companyId, "user", input.actor.userId ?? "");
        if (membership?.membershipRole === "owner" || membership?.membershipRole === "admin") {
          return allow({ action: input.action, reason: "allow_role_default",
            explanation: "Allowed by the active company owner or administrator role." });
        }
        return deny({ action: input.action, reason: "deny_missing_grant",
          explanation: "Only a company owner, company administrator, or instance administrator can confirm a workspace controller has stopped." });
      }
      // What instance-admin elevation used to give cloud tenant users is
      // replaced by company-scoped visibility: an active membership in the
      // resource company grants the same read surface a same-company agent
      // gets, and non-viewer members may mutate issues inside their company.
      // Cross-company access stays denied.
      if (input.actor.source === "cloud_tenant" && input.actor.userId) {
        const membership = await getActiveMembership(companyId, "user", input.actor.userId);
        if (membership) {
          if (
            input.action === "agent:read" ||
            input.action === "company_scope:read" ||
            input.action === "decision_queue:read" ||
            input.action === "goal:read" ||
            input.action === "issue:read" ||
            input.action === "project:read"
          ) {
            return allow({
              action: input.action,
              reason: "allow_company_member",
              explanation: "Allowed by active cloud tenant company membership.",
            });
          }
          if (
            (
              input.action === "issue:comment" ||
              input.action === "issue:mutate" ||
              input.action === "decision_queue:manage" ||
              input.action === "decision_triage:manage" ||
              input.action === "goal:manage"
            ) &&
            membership.membershipRole !== "viewer"
          ) {
            return allow({
              action: input.action,
              reason: "allow_company_member",
              explanation: "Allowed by active cloud tenant company membership.",
            });
          }
        }
      }
      if (!input.actor.userId) {
        return deny({
          action: input.action,
          reason: "deny_unauthenticated",
          explanation: "User id is required.",
        });
      }
      if (isConnectionManagementAction(input.action) && input.resource.type === "connection_management") {
        const membership = await getActiveMembership(companyId, "user", input.actor.userId);
        if (!membership || (!input.resource.readOnly && input.action !== "connections:read" && membership.membershipRole === "viewer")) {
          return deny({ action: input.action, reason: "deny_missing_membership", explanation: "Connection management requires an active, eligible company membership." });
        }
        if (input.resource.readOnly || input.action === "connections:read") {
          return allow({ action: input.action, reason: "allow_company_member", explanation: "Management metadata is visible to active company members, subject to resource visibility." });
        }
        if (input.resource.selfServiceUserId === input.actor.userId &&
            ["connections:read", "connections:configure", "connections:profiles"].includes(input.action)) {
          return allow({ action: input.action, reason: "allow_self", explanation: "Allowed by personal account or connection creator authority." });
        }
        if (input.action === "connections:profiles" && input.resource.selfServiceAgentInstalls) {
          return decidePrincipalGrant({ companyId, principalType: "user", principalId: input.actor.userId,
            action: input.action, permissionKey: "agents:configure", scope: input.scope });
        }
        const userPermission = input.action === "connections:gateway" ? "tools:admin"
          : input.action === "connections:profiles" && input.resource.operation.includes("/delegations") ? "tools:manage_connections"
          : permissionKey!;
        const granted = await decidePrincipalGrant({ companyId, principalType: "user", principalId: input.actor.userId,
          action: input.action, permissionKey: userPermission, scope: input.scope });
        // Existing human setup tests are available to connection managers. The
        // acting agent still needs tools:use and normal execution policy.
        if (!granted.allowed && granted.reason === "deny_missing_grant" && input.action === "connections:test") {
          return decidePrincipalGrant({ companyId, principalType: "user", principalId: input.actor.userId,
            action: input.action, permissionKey: "tools:manage_connections", scope: input.scope });
        }
        if (!granted.allowed && granted.reason === "deny_missing_grant" && input.action === "connections:profiles" &&
            ["owner", "admin"].includes(membership.membershipRole ?? "")) {
          return decidePrincipalGrant({ companyId, principalType: "user", principalId: input.actor.userId,
            action: input.action, permissionKey: "tools:admin", scope: input.scope });
        }
        return granted;
      }
      if (taskAssignmentAction) {
        if (!(await assignmentTargetIsInCompany(input.resource))) {
          return deny({
            action: input.action,
            reason: "deny_company_boundary",
            explanation: "Task assignment target agent is not active in the target company.",
          });
        }
        const policyEffect = await requestedAssignmentPolicy();
        taskAssignmentPolicyEffect = policyEffect;
        const policyDeny = await denyForAssignmentPolicyIfNeeded(policyEffect);
        if (policyDeny) return policyDeny;
        const membership = await getActiveMembership(companyId, "user", input.actor.userId);
        if (policyEffect.kind === "none" && membership && membership.membershipRole !== "viewer") {
          return allow({
            action: input.action,
            reason: "allow_simple_company_member",
            explanation: "Allowed by simple mode company-wide task assignment default.",
          });
        }
      }
      if (input.action === "agent_config:read") {
        return decideWithAgentConfigReadGrant("user", input.actor.userId);
      }
      if (input.action === "agent_config:update" || input.action === "agent_instructions:update") {
        return decideWithProtectedChangeGrants("user", input.actor.userId, {
          direct: "agents:configure",
          suggest: "agents:suggest-changes",
        });
      }
      if (input.action === "skill_config:update") {
        return decideWithProtectedChangeGrants("user", input.actor.userId, {
          direct: "skills:create",
          suggest: "skills:suggest-changes",
        });
      }
      if (!permissionKey) {
        if (input.action === "issue:comment" || input.action === "issue:mutate") {
          if (
            input.resource.type !== "issue" ||
            !input.resource.issueId ||
            typeof input.resource.status !== "string" ||
            input.resource.assigneeAgentId === undefined ||
            input.resource.assigneeUserId === undefined
          ) {
            return deny({
              action: input.action,
              reason: "deny_unsupported_action",
              explanation: `No user permission mapping exists for ${input.action}.`,
            });
          }
          const membership = await getActiveMembership(companyId, "user", input.actor.userId);
          if (membership && membership.membershipRole !== "viewer") {
            return allow({
              action: input.action,
              reason: "allow_simple_company_member",
              explanation: "Allowed by standard same-company board membership issue mutation.",
            });
          }
          if (membership) {
            return deny({
              action: input.action,
              reason: "deny_missing_grant",
              explanation: `Viewer membership does not grant ${input.action}.`,
            });
          }
          return deny({
            action: input.action,
            reason: "deny_missing_membership",
            explanation: "This user is not an active member of this company.",
          });
        }
        if (
          input.action === "agent:read" ||
          input.action === "agent:wake" ||
          input.action === "company_scope:read" ||
          input.action === "decision_queue:manage" ||
          input.action === "decision_queue:read" ||
          input.action === "decision_triage:manage" ||
          input.action === "goal:read" ||
          input.action === "goal:manage" ||
          input.action === "issue:read" ||
          input.action === "project:read" ||
          input.action === "runtime:manage" ||
          input.action === "secrets:read" ||
          input.action === "secrets:propose"
        ) {
          const membership = await getActiveMembership(companyId, "user", input.actor.userId);
          // Mirroring the tasks:assign carve-out above, viewers keep the
          // read-only visibility actions but not the privileged ones.
          const requiresNonViewer =
            input.action === "agent:wake" ||
            input.action === "runtime:manage" ||
            input.action === "secrets:read" ||
            input.action === "decision_queue:manage" ||
            input.action === "decision_triage:manage" ||
            input.action === "goal:manage";
          if (membership && (!requiresNonViewer || membership.membershipRole !== "viewer")) {
            return allow({
              action: input.action,
              reason: "allow_simple_company_member",
              explanation: "Allowed by standard same-company board membership visibility.",
            });
          }
          if (membership) {
            return deny({
              action: input.action,
              reason: "deny_missing_grant",
              explanation: `Viewer membership does not grant ${input.action}.`,
            });
          }
          return deny({
            action: input.action,
            reason: "deny_missing_membership",
            explanation: "This user is not an active member of this company.",
          });
        }
        return deny({
          action: input.action,
          reason: "deny_unsupported_action",
          explanation: `No user permission mapping exists for ${input.action}.`,
        });
      }
      if (taskAssignmentAction) {
        const grantDecision = await decideWithTaskAssignmentGrants("user", input.actor.userId);
        if (grantDecision.allowed) return grantDecision;
        const policyEffect = taskAssignmentPolicyEffect ?? await requestedAssignmentPolicy();
        if (policyEffect.kind === "restricted") return denyRestrictedAssignmentPolicy(policyEffect);
        return grantDecision;
      }
      return decidePrincipalGrant({
        companyId,
        principalType: "user",
        principalId: input.actor.userId,
        action: input.action,
        permissionKey,
        scope: input.scope,
      });
    }

    const actorAgentId = input.actor.agentId ?? null;
    if (!actorAgentId) {
      return deny({
        action: input.action,
        reason: "deny_unauthenticated",
        explanation: "Agent authentication required.",
      });
    }
    if (input.actor.companyId !== companyId) {
      return deny({
        action: input.action,
        reason: "deny_company_boundary",
        explanation: "Agent key cannot access another company.",
      });
    }

    const actorAgent = await loadAgent(actorAgentId, input.actor);
    if (!actorAgent || actorAgent.companyId !== companyId) {
      return deny({
        action: input.action,
        reason: "deny_company_boundary",
        explanation: "Actor agent was not found in the target company.",
      });
    }

    if (isConnectionManagementAction(input.action) &&
        (input.actor.keyScope?.kind === "skill_test" || input.actor.keyScope?.kind === "task_bridge")) {
      return deny({ action: input.action, reason: "deny_scope", explanation: "Scoped test and task bridge credentials cannot administer connections." });
    }

    if (input.actor.keyScope?.kind === "skill_test") {
      const skillTestDecision = decideSkillTestAccess({
        action: input.action,
        resource: input.resource,
        scope: input.actor.keyScope,
      });
      if (skillTestDecision) return skillTestDecision;
    }

    if (input.actor.keyScope?.kind === "task_bridge") {
      const keyId = input.actor.keyId ?? null;
      if (!keyId) {
        return deny({
          action: input.action,
          reason: "deny_scope",
          explanation: "Task bridge key context is missing.",
        });
      }
      const taskBridgeDecision = await decideTaskBridgeAccess({
        actorAgentId,
        action: input.action,
        resource: input.resource,
        scope: input.actor.keyScope,
        keyId,
      });
      if (taskBridgeDecision) return taskBridgeDecision;
    }

    const trustResolution = await resolveActorTrust({
      actorAgent,
      actor: input.actor,
      companyId,
      resource: input.resource,
    });
    const directParentReportTarget =
      input.action === "issue:comment" &&
      await isDirectParentReportTarget({
        actor: input.actor,
        actorAgentId,
        companyId,
        resource: input.resource,
      });
    const lowTrustDecision = await decideLowTrustAccess({
      actorAgentId,
      actor: input.actor,
      action: input.action,
      resource: input.resource,
      resolution: trustResolution,
      directParentReportTarget,
    });
    if (lowTrustDecision) {
      if (!lowTrustDecision.allowed) return lowTrustDecision;
      if (
        input.action === "agent:read" ||
        input.action === "agent:wake" ||
        input.action === "company_scope:read" ||
        input.action === "decision_queue:read" ||
        input.action === "issue:comment" ||
        input.action === "issue:read" ||
        input.action === "project:read" ||
        input.action === "runtime:manage" ||
        input.action === "secrets:read" ||
        input.action === "secrets:propose"
      ) {
        return lowTrustDecision;
      }
    }

    const visibleIssueWriteDecision =
      trustResolution.kind === "standard" &&
      (input.action === "issue:comment" || input.action === "issue:mutate")
        ? await decideVisibleIssueWrite()
        : null;
    if (visibleIssueWriteDecision && !visibleIssueWriteDecision.allowed) {
      return visibleIssueWriteDecision;
    }

    if (
      trustResolution.kind === "standard" &&
      input.action === "issue:comment" &&
      directParentReportTarget
    ) {
      return allow({
        action: input.action,
        reason: "allow_direct_parent_report",
        explanation: "Allowed because the target is the current run issue's direct parent under the standard trust preset.",
      });
    }


    if (input.action === "inbox:manage") {
      if (!isSimpleAssignableAgentStatus(actorAgent.status)) {
        return deny({
          action: input.action,
          reason: "deny_missing_membership",
          explanation: "Actor agent is not active in the target company.",
        });
      }
      const responsibleUserId = input.actor.onBehalfOfUserId?.trim() || null;
      const explicitTargetUserId = typeof input.scope?.userId === "string"
        ? input.scope.userId.trim() || null
        : null;
      const targetUserId = explicitTargetUserId ?? responsibleUserId;
      if (!targetUserId) {
        return deny({
          action: input.action,
          reason: "inbox_target_user_unresolved",
          explanation: "Inbox target user could not be resolved from the request or responsible-user context.",
        });
      }

      const targetSnapshot = await getResponsibleUserSnapshot({
        actor: input.actor,
        companyId,
        userId: targetUserId,
      });
      if (!targetSnapshot.userExists || !targetSnapshot.activeMembership) {
        return deny({
          action: input.action,
          reason: "deny_missing_membership",
          explanation: "The person whose inbox was requested is not an active member of this company.",
        });
      }

      const policy = await db
        .select({
          mode: userInboxAgentPolicies.mode,
          allowedAgentIds: userInboxAgentPolicies.allowedAgentIds,
        })
        .from(userInboxAgentPolicies)
        .where(
          and(
            eq(userInboxAgentPolicies.companyId, companyId),
            eq(userInboxAgentPolicies.userId, targetUserId),
          ),
        )
        .then((rows) => rows[0] ?? null);

      if (targetUserId !== responsibleUserId) {
        // A scoped grant remains an administrative override, including over a
        // disabled user policy. Otherwise, a materialized target-user policy is
        // explicit consent for agents selected in the profile control. The
        // implicit default-open policy remains responsible-user-only so an
        // absent row never becomes a company-wide cross-user grant.
        const grant = await findGrant(companyId, "agent", actorAgentId, "inbox:manage");
        if (grant && grant.scope?.responsibleUserOnly !== true &&
            (await scopeAllows(db, companyId, grant.scope, { userId: targetUserId }))) {
          return allow({
            action: input.action,
            reason: "allow_explicit_grant",
            explanation: "Allowed by explicit grant inbox:manage.",
            inboxPolicyMode: "grant_override",
            grant: {
              principalType: "agent",
              principalId: actorAgentId,
              permissionKey: "inbox:manage",
              scope: grant.scope ?? null,
            },
          });
        }

        if (policy?.mode === "disabled") {
          return deny({
            action: input.action,
            reason: "inbox_management_disabled",
            explanation: "This person has turned off agent management of their inbox.",
          });
        }
        if (policy?.mode === "allowlist" && !policy.allowedAgentIds.includes(actorAgentId)) {
          return deny({
            action: input.action,
            reason: "inbox_agent_not_allowed",
            explanation: "This agent is not on the list of agents this person allows to manage their inbox.",
          });
        }
        if (policy?.mode === "open" || policy?.mode === "allowlist") {
          return allow({
            action: input.action,
            reason: "allow_user_inbox_policy",
            inboxPolicyMode: policy.mode,
            explanation: policy.mode === "allowlist"
              ? "Allowed by the target user's inbox agent allowlist."
              : "Allowed by the target user's saved open inbox policy.",
          });
        }

        if (grant) {
          return deny({
            action: input.action,
            reason: "deny_scope",
            explanation: "Permission inbox:manage does not cover the requested user.",
            grant: {
              principalType: "agent",
              principalId: actorAgentId,
              permissionKey: "inbox:manage",
              scope: grant.scope ?? null,
            },
          });
        }
        return deny({
          action: input.action,
          reason: "deny_missing_grant",
          explanation: "Missing permission: inbox:manage.",
        });
      }

      if (policy?.mode === "disabled") {
        return deny({
          action: input.action,
          reason: "inbox_management_disabled",
          explanation: "This person has turned off agent management of their inbox.",
        });
      }
      if (policy?.mode === "allowlist" && !policy.allowedAgentIds.includes(actorAgentId)) {
        return deny({
          action: input.action,
          reason: "inbox_agent_not_allowed",
          explanation: "This agent is not on the list of agents this person allows to manage their inbox.",
        });
      }

      return allow({
        action: input.action,
        reason: "allow_self",
        inboxPolicyMode: policy?.mode ?? "open",
        explanation: policy?.mode === "allowlist"
          ? "Allowed by the responsible user's inbox agent allowlist."
          : "Allowed by the responsible user's default-open inbox policy.",
      });
    }

    if (
      input.action === "agent:read" ||
      input.action === "company_scope:read" ||
      input.action === "decision_queue:read" ||
      input.action === "goal:read" ||
      input.action === "issue:read" ||
      input.action === "project:read" ||
      input.action === "runtime:manage" ||
      input.action === "secrets:read" ||
      input.action === "secrets:propose"
    ) {
      return allow({
        action: input.action,
        reason: "allow_company_agent",
        explanation: "Allowed by standard same-company agent visibility.",
      });
    }

    if (
      input.action === "decision_queue:manage" ||
      input.action === "decision_triage:manage" ||
      input.action === "goal:manage"
    ) {
      if (!isSimpleAssignableAgentStatus(actorAgent.status)) {
        return deny({
          action: input.action,
          reason: "deny_missing_membership",
          explanation: "Actor agent is not active in the target company.",
        });
      }
      return allow({
        action: input.action,
        reason: "allow_company_agent",
        explanation: "Allowed for an active standard-scope company agent.",
      });
    }

    if (input.action === "agent:wake" && input.resource.type === "agent" && input.resource.agentId === actorAgentId) {
      return allow({
        action: input.action,
        reason: "allow_self",
        explanation: "Allowed because the actor is waking itself.",
      });
    }

    if (taskAssignmentAction) {
      if (!isSimpleAssignableAgentStatus(actorAgent.status)) {
        return deny({
          action: input.action,
          reason: "deny_missing_membership",
          explanation: "Actor agent is not active for simple mode task assignment.",
        });
      }
      if (!(await assignmentTargetIsInCompany(input.resource))) {
        return deny({
          action: input.action,
          reason: "deny_company_boundary",
          explanation: "Task assignment target agent is not active in the target company.",
        });
      }
      if (
        actorAgent.role !== "ceo" &&
        !canCreateAgentsLegacy(actorAgent) &&
        hasExplicitTaskAssignDenial(actorAgent.permissions)
      ) {
        const grantDecision = await decideWithTaskAssignmentGrants("agent", actorAgentId);
        if (!grantDecision.allowed) {
          return grantDecision;
        }
      }
      const policyEffect = await requestedAssignmentPolicy();
      const policyDeny = await denyForAssignmentPolicyIfNeeded(policyEffect);
      if (policyDeny) return policyDeny;
      if (policyEffect.kind === "restricted") {
        const grantDecision = await decideWithTaskAssignmentGrants("agent", actorAgentId);
        if (grantDecision.allowed) return grantDecision;
        return denyRestrictedAssignmentPolicy(policyEffect);
      }
      if (trustResolution.kind === "standard") return decideVisibleIssueWrite();
      return allow({
        action: input.action,
        reason: "allow_simple_company_member",
        explanation: "Allowed by the existing bounded task assignment rule.",
      });
    }

    if (input.action === "issue:comment" || input.action === "issue:mutate") {
      const resource = input.resource.type === "issue" ? input.resource : null;
      if (resource?.assigneeAgentId === actorAgentId) {
        return allow({
          action: input.action,
          reason: "allow_self",
          explanation: "Allowed because the actor owns the assigned issue.",
        });
      }
      if (!resource?.assigneeAgentId) {
        return allow({
          action: input.action,
          reason: "allow_company_agent",
          explanation: "Allowed because the issue has no agent assignee.",
        });
      }
      if (
        input.action === "issue:comment" &&
        resource?.issueId &&
        await agentHasMentionGrantOnIssue({
          action: input.action,
          companyId,
          issueId: resource.issueId,
          issueAssigneeAgentId: resource.assigneeAgentId ?? null,
          actorAgentId,
        })
      ) {
        return allowIssueMentionGrant(input.action);
      }
      if (visibleIssueWriteDecision) return visibleIssueWriteDecision;
    }
    if (
      input.action === "agent_config:update" &&
      input.resource.type === "agent" &&
      input.resource.agentId === actorAgentId &&
      !scopeBoolean(input.scope, "requiresChangeGrant")
    ) {
      return allow({
        action: input.action,
        reason: "allow_self",
        explanation: "Allowed because the actor is updating its own agent configuration.",
      });
    }

    if (input.action === "agent_config:read") {
      if (input.resource.type === "agent" && input.resource.agentId === actorAgentId) {
        return allow({
          action: input.action,
          reason: "allow_self",
          explanation: "Allowed because the actor is reading its own agent configuration.",
        });
      }
      return decideWithAgentConfigReadGrant("agent", actorAgentId);
    }

    if (input.action === "agent_instructions:update") {
      if (!isSimpleAssignableAgentStatus(actorAgent.status) || !input.actor.onBehalfOfUserId) {
        return deny({ action: input.action, reason: "deny_missing_membership", explanation: "Instruction edits require an active agent and a responsible user." });
      }
      // Explicit configure/suggest restrictions still govern content changes.
      // Only self edits may fall back to the responsible user's target access.
      const restricted = await decideWithProtectedChangeGrants("agent", actorAgentId, {
        direct: "agents:configure", suggest: "agents:suggest-changes",
      });
      if (restricted.reason !== "deny_no_grant" || input.resource.type !== "agent" || input.resource.agentId !== actorAgentId) return restricted;
      return allow({ action: input.action, reason: "allow_self", explanation: "Own instruction content edit, subject to the responsible user's target edit access." });
    }

    if (input.action === "agent_config:update") {
      const agentPatch = scopeBoolean(input.scope, AGENT_HOST_COMMAND_GRANT_SCOPE_FLAG);
      const changeDecision = await decideWithProtectedChangeGrants("agent", actorAgentId, {
        direct: "agents:configure",
        suggest: "agents:suggest-changes",
      }, agentPatch ? withoutScopeKey(input.scope, AGENT_HOST_COMMAND_GRANT_SCOPE_FLAG) : input.scope);
      if (changeDecision.allowed || changeDecision.reason === "deny_missing_membership" || !agentPatch) {
        return changeDecision;
      }
      const hostCommandGrant = await findGrant(companyId, "agent", actorAgentId, AGENT_HOST_COMMAND_GRANT_KEY);
      if (
        input.resource.type === "agent" &&
        await agentHostCommandGrantApplies({
          actor: input.actor, grant: hostCommandGrant,
          isInstanceAdmin: hostCommandGrantInstanceAdminCheck(db as Db, isInstanceAdmin),
        })
      ) {
        return allow({
          action: input.action,
          reason: "allow_host_command_grant",
          explanation: `Allowed by ${AGENT_HOST_COMMAND_GRANT_KEY}, saved by an instance admin.`,
          grant: {
            principalType: "agent",
            principalId: actorAgentId,
            permissionKey: AGENT_HOST_COMMAND_GRANT_KEY,
            scope: hostCommandGrant?.scope ?? null,
          },
        });
      }
      return changeDecision;
    }

    if (input.action === "skill_config:update") {
      return decideWithProtectedChangeGrants("agent", actorAgentId, {
        direct: "skills:create",
        suggest: "skills:suggest-changes",
      });
    }

    if (permissionKey) {
      const grantDecision = await decidePrincipalGrant({
        companyId,
        principalType: "agent",
        principalId: actorAgentId,
        action: input.action,
        permissionKey,
        scope: input.scope,
      });
      if (grantDecision.allowed) return grantDecision;
    }

    if (input.action === "agents:create" && canCreateAgentsLegacy(actorAgent)) {
      return allow({
        action: input.action,
        reason: "allow_legacy_agent_creator",
        explanation: "Allowed by legacy agent creator authority.",
      });
    }

    // Active-checkout management deliberately does not ride on
    // canCreateAgents: that flag is default-on for standard-trust agents, and
    // coupling would let any peer write over another agent's checked-out
    // issue. CEOs, explicit grants, and the manager chain remain the paths.
    if (input.action === "tasks:manage_active_checkouts" && actorAgent.role === "ceo") {
      return allow({
        action: input.action,
        reason: "allow_legacy_agent_creator",
        explanation: "Allowed by legacy agent creator authority.",
      });
    }

    if (
      input.action === "tasks:manage_active_checkouts" &&
      input.resource.type === "issue" &&
      input.resource.assigneeAgentId &&
      await isManagerOf(companyId, actorAgentId, input.resource.assigneeAgentId)
    ) {
      return allow({
        action: input.action,
        reason: "allow_manager_chain",
        explanation: "Allowed because the actor manages the issue assignee in the reporting chain.",
      });
    }

    return deny({
      action: input.action,
      reason: "deny_missing_grant",
      explanation: permissionKey
        ? `Missing permission: ${permissionKey}.`
        : `No agent permission mapping exists for ${input.action}.`,
    });
  }

  async function applyResponsibleUserIntersection(
    input: {
      actor: AuthorizationActor;
      action: AuthorizationAction;
      resource: AuthorizationResource;
      scope?: Record<string, unknown> | null;
    },
    agentDecision: AuthorizationDecision,
  ): Promise<AuthorizationDecision> {
    const responsibleUserId = input.actor.onBehalfOfUserId?.trim();
    if (input.actor.type === "agent" && isConnectionManagementAction(input.action) && !responsibleUserId) {
      return deny({ action: input.action, reason: "deny_missing_membership", code: "RESPONSIBLE_USER_UNAVAILABLE",
        explanation: "Connection management requires an authenticated responsible user." });
    }
    if (
      input.actor.type !== "agent" ||
      input.action === "inbox:manage" ||
      !responsibleUserId ||
      !agentDecision.allowed
    ) {
      return agentDecision;
    }

    const companyId = companyIdForResource(input.resource);
    const snapshot = isConnectionManagementAction(input.action)
      ? await loadResponsibleUserSnapshot(companyId, responsibleUserId)
      : await getResponsibleUserSnapshot({ actor: input.actor, companyId, userId: responsibleUserId });
    const denyCode: AuthorizationDecision["code"] =
      snapshot.userExists && snapshot.activeMembership
        ? "RESPONSIBLE_USER_UNAUTHORIZED"
        : "RESPONSIBLE_USER_UNAVAILABLE";

    if (
      activeResponsibleUserCanAuthorizeAgentGrantedSkillChange(
        input.action,
        snapshot.activeMembership,
        agentDecision,
        input.actor.agentId,
      )
    ) {
      // Skill mutations are governed by the agent's explicit skill-change
      // grant. The responsible-user intersection still requires an active
      // non-viewer user, but does not require duplicating that grant on the
      // responsible user's board account for standard heartbeat JWTs.
      return agentDecision;
    }

    const userDecision = snapshot.userExists && snapshot.activeMembership
      ? await decideBase({
          ...input,
          actor: {
            type: "board",
            userId: responsibleUserId,
            companyIds: [companyId],
            memberships: [snapshot.activeMembership],
            isInstanceAdmin: false,
            ignoreInstanceAdmin: true,
            source: "session",
          },
        })
      : deny({
          action: input.action,
          reason: "deny_missing_membership",
          explanation: "The person this agent acts for is no longer an active member of this company.",
        });

    if (
      !userDecision.allowed &&
      userDecision.reason === "deny_unsupported_action" &&
      activeResponsibleUserCanAuthorizeIssueAction(input.action, snapshot.activeMembership)
    ) {
      return agentDecision;
    }

    if (userDecision.allowed) return agentDecision;

    const denied = deny({
      action: input.action,
      reason: userDecision.reason,
      code: denyCode,
      explanation:
        denyCode === "RESPONSIBLE_USER_UNAVAILABLE"
          ? "The person this agent acts for is no longer an active member of this company."
          : plainDelegatedUserDenial("The person this agent acts for", userDecision, input.action),
      grant: userDecision.grant,
    });

    logger.warn({
      authzMode: responsibleUserAuthzShadowMode() ? "shadow" : "enforce",
      code: denied.code,
      reason: userDecision.reason,
      action: input.action,
      resourceType: input.resource.type,
      companyId,
      actorAgentId: input.actor.agentId ?? null,
      responsibleUserId,
    }, "responsible-user authorization intersection denied");

    return input.action !== "agent_instructions:update" && !isConnectionManagementAction(input.action) && responsibleUserAuthzShadowMode() ? agentDecision : denied;
  }

  async function applyAuthorizingUserIntersection(
    input: {
      actor: AuthorizationActor;
      action: AuthorizationAction;
      resource: AuthorizationResource;
      scope?: Record<string, unknown> | null;
    },
    agentDecision: AuthorizationDecision,
  ): Promise<AuthorizationDecision> {
    const authorizingUserId = input.actor.authorizingUserId?.trim();
    if (input.actor.type !== "agent" || !authorizingUserId || !agentDecision.allowed) return agentDecision;

    const companyId = companyIdForResource(input.resource);
    // External authority always uses current membership, without the request's
    // responsible-user memo or rollout exceptions for agent-owned grants. A
    // batch of read decisions reads that membership from the database once.
    const snapshot = await batchRead(`responsible:${companyId}:${authorizingUserId}`,
      () => loadResponsibleUserSnapshot(companyId, authorizingUserId));
    const userDecision = snapshot.userExists && snapshot.activeMembership
      ? await decideBase({
          ...input,
          actor: { type: "board", userId: authorizingUserId, ignoreInstanceAdmin: true, source: "session" },
        })
      : deny({
          action: input.action,
          reason: "deny_missing_membership",
          explanation: "The authorizing user is not an active company member.",
        });
    if (userDecision.allowed) return agentDecision;

    return deny({
      action: input.action,
      reason: userDecision.reason,
      explanation: plainDelegatedUserDenial("The person who authorized this agent", userDecision, input.action),
      grant: userDecision.grant,
    });
  }

  async function decide(input: {
    actor: AuthorizationActor;
    action: AuthorizationAction;
    resource: AuthorizationResource;
    scope?: Record<string, unknown> | null;
  }, options?: { interactionPolicy: "defer_to_mutation" }): Promise<AuthorizationDecision> {
    if (!readSnapshot) {
      const ephemeralSnapshot: ReadAuthorizationSnapshot = {
        issues: new Map(),
        projects: new Map(),
        agents: new Map(),
        runs: new Map(),
        memo: new Map(),
      };
      return createAuthorizationService(db, ephemeralSnapshot).decide(input, options);
    }
    const agentDecision = await measureWorkspaceAuthorization("authorization.base", () => decideBase(input));
    const responsibleDecision = await measureWorkspaceAuthorization("authorization.responsible_user", () => applyResponsibleUserIntersection(input, agentDecision));
    const intersectedDecision = await measureWorkspaceAuthorization("authorization.authorizing_user", () => applyAuthorizingUserIntersection(input, responsibleDecision));
    const interactionActorId = currentPluginInteractionOrigin()?.agentId
      ?? (input.actor.type === "agent" ? input.actor.agentId : undefined);
    if (intersectedDecision.allowed && interactionActorId && options?.interactionPolicy !== "defer_to_mutation") {
      const operation: AgentInteractionOperation | null = input.action === "tasks:assign" && input.resource.type === "issue" ? "assign"
        : input.action === "issue:comment" && input.resource.type === "issue" ? "comment"
        : (input.action === "issue:mutate" || input.action === "project:write_workspace") && input.resource.type === "issue" ? "edit"
        : input.action === "agent_config:update" || input.action === "agent_instructions:update" ? "configure"
        : null;
      if (operation) {
        const resource = input.resource;
        const denial = await agentInteractionDenial(db, {
          companyId: resource.companyId, actorAgentId: interactionActorId, operation,
          ...(resource.type === "issue" ? {
            issueId: resource.issueId, parentIssueId: operation === "assign" && !resource.issueId ? resource.parentIssueId : undefined,
            targetAgentId: operation === "assign" ? resource.assigneeAgentId : undefined,
            assigneeUserId: operation === "assign" ? resource.assigneeUserId : undefined,
          } : resource.type === "agent" ? { targetAgentId: resource.agentId } : {}),
        });
        if (denial) return { allowed: false, action: input.action, reason: "deny_agent_interaction",
          code: denial.code, interactionDenial: denial,
          explanation: `Agent interaction is disabled by ${denial.permission}. A human permission manager can change this setting.` };
      }
    }
    if (
      input.action === "project:read"
      && input.resource.type === "project"
      && input.resource.projectId
      && intersectedDecision.allowed
      && intersectedDecision.reason !== "allow_local_board"
      && (input.actor.authorizingUserId || issuePrivacyMode() !== "off")
    ) {
      const resource = input.resource;
      const privacyDecision = await measureWorkspaceAuthorization("authorization.project_privacy", async () => {
        const retainedProject = readSnapshot?.projects.get(resource.projectId!);
        const retainedReadable = retainedProject?.companyId === resource.companyId
          && typeof retainedProject.visibility === "string" && typeof retainedProject.readable === "boolean"
          ? { project: { id: retainedProject.id, companyId: retainedProject.companyId, visibility: retainedProject.visibility },
              readable: retainedProject.readable }
          : null;
        let project: { id: string; companyId: string; visibility: string; readable?: boolean } | null = null;
        let readable = false;
        if (retainedReadable) {
          project = retainedReadable.project;
          readable = retainedReadable.readable;
        } else if (supportsPreparedStatements(db)) {
          const projectRow = await readOncePerRequest(
            `project-privacy:${issuePrivacyActorKey(input.actor)}:${resource.companyId}:${resource.projectId!}`,
            () => {
              const { shape, params } = singleActorPrivacyBinding(input.actor);
              return authorizationReadProjectPrivacyStatement(db, shape)
                .execute({ ...params, projectId: resource.projectId!, companyId: resource.companyId })
                .then((rows) => rows[0] ?? null);
            },
          );
          project = projectRow;
          readable = projectRow?.readable ?? false;
        } else {
          project = await db
            .select({ id: projects.id, companyId: projects.companyId, visibility: projects.visibility })
            .from(projects)
            .where(and(eq(projects.id, resource.projectId!), eq(projects.companyId, resource.companyId)))
            .then((rows) => rows[0] ?? null);
          readable = project ? await canActorReadProjectPrivacy(db, input.actor, project) : true;
        }
        if (project && !readable) {
          const denied = deny({
            action: input.action,
            reason: "deny_project_private",
            explanation: "Project is private and the actor is not an access member.",
          });
          logger.warn({
            authzMode: issuePrivacyMode(),
            action: input.action,
            companyId: project.companyId,
            projectId: project.id,
            actorType: input.actor.type,
            actorUserId: input.actor.type === "board" ? input.actor.userId ?? null : null,
            actorAgentId: input.actor.type === "agent" ? input.actor.agentId ?? null : null,
            reason: denied.reason,
          }, "project privacy would deny read");
          return !input.actor.authorizingUserId && issuePrivacyMode() === "shadow" ? intersectedDecision : denied;
        }
        return null;
      });
      if (privacyDecision) return privacyDecision;
    }
    if (
      input.action !== "issue:read"
      || input.resource.type !== "issue"
      || !input.resource.issueId
      || !intersectedDecision.allowed
    ) return intersectedDecision;

    const resource = input.resource;
    return measureWorkspaceAuthorization("authorization.task_privacy", async () => {
      const retainedIssue = readSnapshot?.issues.get(resource.issueId!);
      const bypassesIssuePrivacy =
        intersectedDecision.reason === "allow_local_board"
        || (!input.actor.authorizingUserId && issuePrivacyMode() === "off");
      if (bypassesIssuePrivacy) {
        const dashboardIssue = retainedIssue?.companyId === resource.companyId
          ? retainedIssue
          : resource.originKind !== undefined
            ? {
                originKind: resource.originKind,
                originId: resource.originId ?? null,
                responsibleUserId: resource.responsibleUserId ?? null,
                assigneeAgentId: resource.assigneeAgentId ?? null,
              }
            : await readOncePerRequest(
                `dashboard-issue:${resource.companyId}:${resource.issueId!}`,
                () => (supportsPreparedStatements(db)
                  ? authorizationLoadDashboardIssueStatement(db).execute({ issueId: resource.issueId!, companyId: resource.companyId })
                  : db
                      .select({
                        originKind: issues.originKind,
                        originId: issues.originId,
                        responsibleUserId: issues.responsibleUserId,
                        assigneeAgentId: issues.assigneeAgentId,
                      })
                      .from(issues)
                      .where(and(eq(issues.id, resource.issueId!), eq(issues.companyId, resource.companyId)))
                ).then((rows) => rows[0] ?? null),
              );
        if (dashboardIssue && !dashboardConversationReadable(input.actor, dashboardIssue)) {
          return deny({
            action: input.action,
            reason: "deny_dashboard_conversation_private",
            explanation: "This personal dashboard conversation is private.",
          });
        }
        return intersectedDecision;
      }
      const issue = retainedIssue?.companyId === resource.companyId ? retainedIssue : await readOncePerRequest(
        `issue-privacy:${issuePrivacyActorKey(input.actor)}:${resource.companyId}:${resource.issueId!}`,
        () => (supportsPreparedStatements(db)
          ? (() => {
              const { shape, params } = singleActorPrivacyBinding(input.actor);
              return authorizationReadIssuePrivacyStatement(db, shape)
                .execute({ ...params, issueId: resource.issueId!, companyId: resource.companyId });
            })()
          : db
              .select({
                id: issues.id,
                companyId: issues.companyId,
                originKind: issues.originKind, originId: issues.originId,
                visibility: issues.visibility,
                privacyRootIssueId: issues.privacyRootIssueId,
                responsibleUserId: issues.responsibleUserId,
                createdByUserId: issues.createdByUserId,
                assigneeUserId: issues.assigneeUserId,
                assigneeAgentId: issues.assigneeAgentId,
                projectId: issues.projectId,
                readable: sql<boolean>`(${issuePrivacyCondition(input.actor)})`.mapWith((value) => value === true || value === "t"),
              })
              .from(issues)
              .where(and(eq(issues.id, resource.issueId!), eq(issues.companyId, resource.companyId)))
        ).then((rows) => rows[0] ?? null),
      );
      if (issue && !dashboardConversationReadable(input.actor, issue)) {
        return deny({
          action: input.action,
          reason: "deny_dashboard_conversation_private",
          explanation: "This personal dashboard conversation is private.",
        });
      }
      const retainedPrivacy = readSnapshot?.issuePrivacy;
      const retainedReadable = retainedPrivacy && retainedIssue?.companyId === resource.companyId
        && retainedPrivacy.issueId === resource.issueId && retainedPrivacy.actorKey === issuePrivacyActorKey(input.actor)
        ? retainedPrivacy.readable : undefined;
      const readable = typeof retainedReadable === "boolean"
        ? retainedReadable
        : typeof issue?.readable === "boolean"
          ? issue.readable
          : issue
            ? await canActorReadIssuePrivacy(db, input.actor, issue)
            : true;
      if (!issue || readable) return intersectedDecision;

      const denied = deny({
        action: input.action,
        reason: "deny_issue_private",
        explanation: "Issue is private and the actor is not an implicit principal or active grantee.",
      });
      logger.warn({
        authzMode: issuePrivacyMode(),
        action: input.action,
        companyId: issue.companyId,
        issueId: issue.id,
        privacyRootIssueId: issue.privacyRootIssueId,
        actorType: input.actor.type,
        actorUserId: input.actor.type === "board" ? input.actor.userId ?? null : null,
        actorAgentId: input.actor.type === "agent" ? input.actor.agentId ?? null : null,
        reason: denied.reason,
      }, "issue privacy would deny read");
      return !input.actor.authorizingUserId && issuePrivacyMode() === "shadow" ? intersectedDecision : denied;
    });
  }

  // A candidate filter only: project policies and responsible-user grants are
  // still evaluated by decide(). Project policies can contribute an additional
  // root/project scope, so the query must also retain projects with such policy.
  async function projectDiscoveryCandidateIds(actor: AuthorizationActor, companyId: string): Promise<string[] | null> {
    if (actor.type !== "agent" || !actor.agentId || actor.keyScope) return null;
    const agent = await loadAgent(actor.agentId, actor);
    if (!agent || agent.companyId !== companyId) return [];
    const run = await loadRunPolicy(actor.runId, companyId, agent.id, actor);
    const teamBoundary = isAgentLowTrustPreset(companyId, agent.permissions)
      ? await loadTeamDerivedLowTrustBoundary(db, { companyId, agentId: agent.id })
      : null;
    const resolution = resolveCoreTrustPreset({ companyId, agent, run, teamBoundary });
    // A project can supply a missing boundary; never prefilter that case.
    if (resolution.kind !== "low_trust_review") return null;
    const ids = new Set(resolution.boundary.projectIds ?? []);
    if (resolution.boundary.rootIssueId) {
      const root = await loadIssue(resolution.boundary.rootIssueId);
      if (root?.companyId === companyId && root.projectId) ids.add(root.projectId);
    }
    return [...ids];
  }

  return {
    decide,
    decideReads,
    decideIssueActions,
    decideReadsForActors,
    projectDiscoveryCandidateIds,
    decidePrincipalGrant,
  };
}

/** Protect disclosure of workspace records and their task-derived app metadata.
 * Filesystem execution and task-bound file roots use current task access instead. */
export async function executionWorkspaceReadSqlCondition(db: Db | DbTransaction, actor: AuthorizationActor): Promise<SQL<boolean>> {
  const issueCondition = await issueReadSqlCondition(db, actor);
  const projectCondition = await projectReadSqlCondition(db, actor);
  return sql<boolean>`(
    (${executionWorkspaces.projectId} is null or exists (
      select 1 from ${projects} where ${projects.id} = ${executionWorkspaces.projectId}
        and ${projects.companyId} = ${executionWorkspaces.companyId} and ${projectCondition}))
    and not exists (select 1 from jsonb_object_keys(coalesce(${executionWorkspaces.metadata}->'_issuePrivacySources', '{}'::jsonb)) source(id)
      where not exists (select 1 from ${issues} where ${issues.id} = ${canonicalExecutionUuid(sql`source.id`)}
        and ${issues.companyId} = ${executionWorkspaces.companyId} and ${issueCondition}))
    and not exists (select 1 from ${issues}
      where ${issues.companyId} = ${executionWorkspaces.companyId}
        and (${issues.executionWorkspaceId} = ${executionWorkspaces.id} or ${issues.id} = ${executionWorkspaces.sourceIssueId})
        and not ${issueCondition})
  )`;
}

/** An approval may contain task-derived payload; every linked task must be readable. */
export async function approvalReadSqlCondition(
  db: Db | DbTransaction,
  actor: AuthorizationActor,
  precomputedReadCondition?: SQL<boolean>,
): Promise<SQL<boolean>> {
  const readable = precomputedReadCondition ?? await issueReadSqlCondition(db, actor);
  const principal = issuePrivacyPrincipal(actor);
  const teamScopeIdExpr = safeTeamUuidSql(sql`${approvals.payload}->>'scopeId'`);
  const teamMemberSqlFor = (subjectType: "user" | "agent", subjectId: string) => sql<boolean>`exists (
    select 1 from ${teamMembers} tm
    join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
    where tm.company_id = ${approvals.companyId}
      and tm.team_id = ${teamScopeIdExpr}
      and tm.subject_type = ${subjectType}
      and tm.subject_id = ${subjectId}
      and t.archived_at is null
  )`;
  let teamBudgetAllowed: SQL<boolean>;
  if (!principal) {
    teamBudgetAllowed = sql<boolean>`false`;
  } else if (principal.type === "user") {
    teamBudgetAllowed = teamMemberSqlFor("user", principal.id);
  } else {
    const responsibleUserIds = [
      ...new Set(
        [actor.onBehalfOfUserId, actor.authorizingUserId].filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        ),
      ),
    ];
    teamBudgetAllowed = responsibleUserIds.reduce<SQL<boolean>>(
      (acc, userId) => sql<boolean>`(${acc} and ${teamMemberSqlFor("user", userId)})`,
      teamMemberSqlFor("agent", principal.id),
    );
  }
  const teamBudgetGate = sql<boolean>`(
    ${approvals.type} <> 'budget_override_required'
    or coalesce(${approvals.payload}->>'scopeType', '') <> 'team'
    or ${approvals.payload}->>'scopeId' is null
    or ${teamBudgetAllowed}
  )`;
  const recordDatabaseIdExpr = canonicalExecutionUuid(sql`${approvals.payload}->>'databaseId'`);
  let recordDatabaseReadAllowed: SQL<boolean>;
  const isBoardAdminBypass =
    actor.type === "board" &&
    (actor.source === "local_implicit" ||
      Boolean(actor.isInstanceAdmin) ||
      (!actor.ignoreInstanceAdmin &&
        actor.source !== "cloud_tenant" &&
        Boolean(actor.userId) &&
        (await readOncePerRequest(`admin:${actor.userId}`, () => readInstanceAdmin(db, actor.userId!)))));
  if (isBoardAdminBypass) {
    recordDatabaseReadAllowed = sql<boolean>`true`;
  } else if (!principal) {
    recordDatabaseReadAllowed = sql<boolean>`false`;
  } else if (principal.type === "agent") {
    const agentCompanyId =
      (actor.type === "agent" ? actor.companyId : null) ??
      (await readOncePerRequest(`approvalAgentCompany:${principal.id}`, async () => {
        const [row] = await db
          .select({ companyId: agents.companyId })
          .from(agents)
          .where(eq(agents.id, principal.id))
          .limit(1);
        return row?.companyId ?? null;
      }));
    const resolvedTrust =
      actor.type === "agent" && actor.keyScope && actor.keyScope.kind !== "standard"
        ? null
        : agentCompanyId
          ? await readOncePerRequest(
              `approvalAgentTrust:${principal.id}:${actor.type === "agent" ? (actor.runId ?? "") : ""}:${agentCompanyId}`,
              () => resolveAgentTrustForRecords(db as Db, actor, agentCompanyId),
            )
          : null;
    const isLowTrustAgent = resolvedTrust ? resolvedTrust.trustPreset === "low_trust_review" : true;
    const isRecordTrustDenied = !resolvedTrust || Boolean(resolvedTrust.trustDeniedDetail);
    const responsibleUserIds = [
      ...new Set(
        [actor.onBehalfOfUserId, actor.authorizingUserId].filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        ),
      ),
    ];
    const isTeamScopedSql = sql<boolean>`(
      rdb.owner_team_id is not null
      or exists (
        select 1 from ${recordDatabasePermissions} rdp_ts
        where rdp_ts.company_id = rdb.company_id
          and rdp_ts.database_id = rdb.id
          and rdp_ts.principal_type = 'team'
      )
    )`;
    const responsibleUserReadSql = (uid: string) => sql<boolean>`(
      (
        rdb.owner_team_id is not null
        and exists (
          select 1 from ${teamMembers} tm
          join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
          where tm.company_id = rdb.company_id
            and tm.team_id = rdb.owner_team_id
            and tm.subject_type = 'user'
            and tm.subject_id = ${uid}
            and t.archived_at is null
        )
      )
      or (
        not (rdb.owner_team_id is not null and rdb.access_mode = 'restricted')
        and rdb.created_by_user_id = ${uid}
      )
      or exists (
        select 1 from ${recordDatabasePermissions} rdp_u
        where rdp_u.company_id = rdb.company_id
          and rdp_u.database_id = rdb.id
          and rdp_u.can_read = true
          and (
            (rdp_u.principal_type = 'user' and rdp_u.principal_id = ${uid})
            or (
              rdp_u.principal_type = 'team'
              and exists (
                select 1 from ${teamMembers} tm
                join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
                where tm.company_id = rdb.company_id
                  and tm.team_id = ${safeTeamUuidSql(sql`rdp_u.principal_id`)}
                  and tm.subject_type = 'user'
                  and tm.subject_id = ${uid}
                  and t.archived_at is null
              )
            )
            or (
              rdp_u.principal_type = 'role'
              and lower(rdp_u.principal_id) in ('*', 'user')
            )
          )
      )
    )`;
    const allResponsibleUsersCanReadSql =
      responsibleUserIds.length > 0
        ? responsibleUserIds.reduce<SQL<boolean>>(
            (acc, uid) => sql<boolean>`(${acc} and ${responsibleUserReadSql(uid)})`,
            sql<boolean>`true`,
          )
        : sql<boolean>`true`;

    if (isRecordTrustDenied) {
      recordDatabaseReadAllowed = sql<boolean>`false`;
    } else if (isLowTrustAgent) {
      const lowTrustTeamScopeGate =
        responsibleUserIds.length > 0
          ? sql<boolean>`(not ${isTeamScopedSql} or ${allResponsibleUsersCanReadSql})`
          : sql<boolean>`true`;
      recordDatabaseReadAllowed = sql<boolean>`exists (
        select 1 from ${recordDatabases} rdb
        where rdb.id = ${recordDatabaseIdExpr}
          and rdb.company_id = ${approvals.companyId}
          and (
            exists (
              select 1 from ${recordDatabasePermissions} rdp
              where rdp.company_id = rdb.company_id
                and rdp.database_id = rdb.id
                and rdp.principal_type = 'agent'
                and rdp.principal_id = ${principal.id}
                and rdp.can_read = true
            )
            or (
              rdb.owner_team_id is not null
              and exists (
                select 1 from ${teamMembers} tm
                join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
                where tm.company_id = rdb.company_id
                  and tm.team_id = rdb.owner_team_id
                  and tm.subject_type = 'agent'
                  and tm.subject_id = ${principal.id}
                  and t.archived_at is null
              )
            )
            or exists (
              select 1 from ${recordDatabasePermissions} rdp
              join ${teamMembers} tm
                on tm.company_id = rdb.company_id
                and tm.team_id = ${safeTeamUuidSql(sql`rdp.principal_id`)}
                and tm.subject_type = 'agent'
                and tm.subject_id = ${principal.id}
              join ${teams} t
                on t.id = tm.team_id
                and t.company_id = tm.company_id
                and t.archived_at is null
              where rdp.company_id = rdb.company_id
                and rdp.database_id = rdb.id
                and rdp.principal_type = 'team'
                and rdp.can_read = true
            )
          )
          and ${lowTrustTeamScopeGate}
      )`;
    } else {
      const standardTeamScopedRestrictedGate =
        responsibleUserIds.length > 0
          ? sql<boolean>`(
              not (rdb.access_mode = 'restricted' and ${isTeamScopedSql})
              or ${allResponsibleUsersCanReadSql}
            )`
          : sql<boolean>`true`;
      const candidateRoles = [
        "*",
        "agent",
        ...(resolvedTrust?.agentRole ? [resolvedTrust.agentRole.toLowerCase()] : []),
      ];
      const candidateRolesSql = sql.join(
        [...new Set(candidateRoles)].map((role) => sql`${role}`),
        sql`, `,
      );
      recordDatabaseReadAllowed = sql<boolean>`exists (
        select 1 from ${recordDatabases} rdb
        where rdb.id = ${recordDatabaseIdExpr}
          and rdb.company_id = ${approvals.companyId}
          and (
            case
              when exists (
                select 1 from ${recordDatabasePermissions} rdp
                where rdp.company_id = rdb.company_id
                  and rdp.database_id = rdb.id
                  and rdp.principal_type = 'agent'
                  and rdp.principal_id = ${principal.id}
              ) then exists (
                select 1 from ${recordDatabasePermissions} rdp
                where rdp.company_id = rdb.company_id
                  and rdp.database_id = rdb.id
                  and rdp.principal_type = 'agent'
                  and rdp.principal_id = ${principal.id}
                  and rdp.can_read = true
              )
              when rdb.owner_team_id is not null and exists (
                select 1 from ${teamMembers} tm
                join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
                where tm.company_id = rdb.company_id
                  and tm.team_id = rdb.owner_team_id
                  and tm.subject_type = 'agent'
                  and tm.subject_id = ${principal.id}
                  and t.archived_at is null
              ) then true
              when exists (
                select 1 from ${recordDatabasePermissions} rdp
                join ${teamMembers} tm
                  on tm.company_id = rdb.company_id
                  and tm.team_id = ${safeTeamUuidSql(sql`rdp.principal_id`)}
                  and tm.subject_type = 'agent'
                  and tm.subject_id = ${principal.id}
                join ${teams} t
                  on t.id = tm.team_id
                  and t.company_id = tm.company_id
                  and t.archived_at is null
                where rdp.company_id = rdb.company_id
                  and rdp.database_id = rdb.id
                  and rdp.principal_type = 'team'
              ) then exists (
                select 1 from ${recordDatabasePermissions} rdp
                join ${teamMembers} tm
                  on tm.company_id = rdb.company_id
                  and tm.team_id = ${safeTeamUuidSql(sql`rdp.principal_id`)}
                  and tm.subject_type = 'agent'
                  and tm.subject_id = ${principal.id}
                join ${teams} t
                  on t.id = tm.team_id
                  and t.company_id = tm.company_id
                  and t.archived_at is null
                where rdp.company_id = rdb.company_id
                  and rdp.database_id = rdb.id
                  and rdp.principal_type = 'team'
                  and rdp.can_read = true
              )
              when exists (
                select 1 from ${recordDatabasePermissions} rdp
                where rdp.company_id = rdb.company_id
                  and rdp.database_id = rdb.id
                  and rdp.principal_type = 'role'
                  and lower(rdp.principal_id) in (${candidateRolesSql})
              ) then (
                (
                  rdb.access_mode = 'restricted'
                  and exists (
                    select 1 from ${recordDatabasePermissions} rdp
                    where rdp.company_id = rdb.company_id
                      and rdp.database_id = rdb.id
                      and rdp.principal_type = 'role'
                      and lower(rdp.principal_id) in (${candidateRolesSql})
                      and rdp.can_read = true
                  )
                )
                or (
                  rdb.access_mode = 'company_open'
                  and not exists (
                    select 1 from ${recordDatabasePermissions} rdp
                    where rdp.company_id = rdb.company_id
                      and rdp.database_id = rdb.id
                      and rdp.principal_type = 'role'
                      and lower(rdp.principal_id) in (${candidateRolesSql})
                      and rdp.can_read = false
                  )
                )
              )
              else rdb.access_mode = 'company_open'
            end
          )
          and ${standardTeamScopedRestrictedGate}
      )`;
    }
  } else {
    const userRoleMatchesSql = sql<boolean>`(
      lower(rdp.principal_id) in ('*', 'user')
      or exists (
        select 1 from ${companyMemberships} cm
        where cm.company_id = rdb.company_id
          and cm.principal_type = 'user'
          and cm.principal_id = ${principal.id}
          and cm.status = 'active'
          and lower(cm.membership_role) = lower(rdp.principal_id)
      )
    )`;
    recordDatabaseReadAllowed = sql<boolean>`exists (
      select 1 from ${recordDatabases} rdb
      where rdb.id = ${recordDatabaseIdExpr}
        and rdb.company_id = ${approvals.companyId}
        and (
          case
            when rdb.access_mode = 'restricted'
              and rdb.owner_team_id is null
              and (
                rdb.created_by_user_id = ${principal.id}
                or exists (
                  select 1 from ${companyMemberships} cm
                  where cm.company_id = rdb.company_id
                    and cm.principal_type = 'user'
                    and cm.principal_id = ${principal.id}
                    and cm.status = 'active'
                    and cm.membership_role = 'owner'
                )
              ) then true
            when exists (
              select 1 from ${recordDatabasePermissions} rdp
              where rdp.company_id = rdb.company_id
                and rdp.database_id = rdb.id
                and rdp.principal_type = 'user'
                and rdp.principal_id = ${principal.id}
            ) then exists (
              select 1 from ${recordDatabasePermissions} rdp
              where rdp.company_id = rdb.company_id
                and rdp.database_id = rdb.id
                and rdp.principal_type = 'user'
                and rdp.principal_id = ${principal.id}
                and rdp.can_read = true
            )
            when rdb.owner_team_id is not null and exists (
              select 1 from ${teamMembers} tm
              join ${teams} t on t.id = tm.team_id and t.company_id = tm.company_id
              where tm.company_id = rdb.company_id
                and tm.team_id = rdb.owner_team_id
                and tm.subject_type = 'user'
                and tm.subject_id = ${principal.id}
                and t.archived_at is null
            ) then true
            when exists (
              select 1 from ${recordDatabasePermissions} rdp
              join ${teamMembers} tm
                on tm.company_id = rdb.company_id
                and tm.team_id = ${safeTeamUuidSql(sql`rdp.principal_id`)}
                and tm.subject_type = 'user'
                and tm.subject_id = ${principal.id}
              join ${teams} t
                on t.id = tm.team_id
                and t.company_id = tm.company_id
                and t.archived_at is null
              where rdp.company_id = rdb.company_id
                and rdp.database_id = rdb.id
                and rdp.principal_type = 'team'
            ) then exists (
              select 1 from ${recordDatabasePermissions} rdp
              join ${teamMembers} tm
                on tm.company_id = rdb.company_id
                and tm.team_id = ${safeTeamUuidSql(sql`rdp.principal_id`)}
                and tm.subject_type = 'user'
                and tm.subject_id = ${principal.id}
              join ${teams} t
                on t.id = tm.team_id
                and t.company_id = tm.company_id
                and t.archived_at is null
              where rdp.company_id = rdb.company_id
                and rdp.database_id = rdb.id
                and rdp.principal_type = 'team'
                and rdp.can_read = true
            )
            when exists (
              select 1 from ${recordDatabasePermissions} rdp
              where rdp.company_id = rdb.company_id
                and rdp.database_id = rdb.id
                and rdp.principal_type = 'role'
                and ${userRoleMatchesSql}
            ) then (
              (
                rdb.access_mode = 'restricted'
                and exists (
                  select 1 from ${recordDatabasePermissions} rdp
                  where rdp.company_id = rdb.company_id
                    and rdp.database_id = rdb.id
                    and rdp.principal_type = 'role'
                    and ${userRoleMatchesSql}
                    and rdp.can_read = true
                )
              )
              or (
                rdb.access_mode = 'company_open'
                and not exists (
                  select 1 from ${recordDatabasePermissions} rdp
                  where rdp.company_id = rdb.company_id
                    and rdp.database_id = rdb.id
                    and rdp.principal_type = 'role'
                    and ${userRoleMatchesSql}
                    and rdp.can_read = false
                )
              )
            )
            else rdb.access_mode = 'company_open'
          end
        )
    )`;
  }
  const recordDatabaseGate = sql<boolean>`(
    ${approvals.payload}->>'databaseId' is null
    or ${recordDatabaseReadAllowed}
  )`;
  return sql<boolean>`${teamBudgetGate} and ${recordDatabaseGate} and not exists (
    select 1 from (values (${approvals.payload}->>'issueId'), (${approvals.payload}->>'sourceIssueId')) claimed(id)
      where claimed.id is not null and not exists (
        select 1 from ${issues}
          where ${issues.id} = ${canonicalExecutionUuid(sql`claimed.id`)}
            and ${issues.companyId} = ${approvals.companyId}
            and ${readable})
  ) and not exists (
    select 1 from ${issueApprovals} ia
      inner join ${issues} on ${issues.id} = ia.issue_id and ${issues.companyId} = ${approvals.companyId}
      where ia.approval_id = ${approvals.id}
        and ia.company_id = ${approvals.companyId}
        and not coalesce(${readable}, false)
  )`;
}

export async function canActorReadApproval(db: Db | DbTransaction, actor: AuthorizationActor, approvalId: string) {
  return db.select({ id: approvals.id }).from(approvals)
    .where(and(eq(approvals.id, approvalId), await approvalReadSqlCondition(db, actor)))
    .limit(1).then(rows => rows.length > 0);
}

export async function canActorReadExecutionWorkspace(db: Db, actor: AuthorizationActor, id: string) {
  return db.select({ id: executionWorkspaces.id }).from(executionWorkspaces)
    .where(and(eq(executionWorkspaces.id, id), await executionWorkspaceReadSqlCondition(db, actor)))
    .limit(1).then(rows => rows.length > 0);
}

/** Recheck the external audience immediately before publishing task-derived content. */
export async function canPublishIssueToChatAudience(
  tx: Db | DbTransaction,
  publication: { issueId: string; companyId: string; conversationId: string; endpointId: string },
): Promise<boolean> {
    const [privacyIssue] = await tx.select().from(issues)
      .where(and(eq(issues.id, publication.issueId), eq(issues.companyId, publication.companyId)));
    if (!privacyIssue) return false;
    if (!(await canActorReadIssuePrivacy(tx, { type: "none" }, privacyIssue))) {
      const [conversation] = await tx.select().from(chatConversations).where(and(
        eq(chatConversations.id, publication.conversationId), eq(chatConversations.companyId, publication.companyId),
        eq(chatConversations.endpointId, publication.endpointId)));
      if (!conversation) return false;
      // An external-chat task that was born private solely for low_trust_review
      // agent containment (not a private team endpoint or human-private task)
      // may still reply back to the exact originating chat conversation.
      if (
        privacyIssue.originKind === "chat_channel" &&
        (privacyIssue.originId === publication.endpointId || Boolean(privacyIssue.originId?.startsWith(`${publication.endpointId}:`))) &&
        privacyIssue.visibility === "private" &&
        privacyIssue.privacyParentIssueId === null &&
        resolveCoreTrustPreset({ companyId: privacyIssue.companyId, issue: privacyIssue }).kind === "low_trust_review"
      ) {
        const [projectRow, channelRow] = await Promise.all([
          privacyIssue.projectId
            ? tx
                .select({ visibility: projects.visibility })
                .from(projects)
                .where(and(eq(projects.id, privacyIssue.projectId), eq(projects.companyId, publication.companyId)))
                .limit(1)
                .then((rows) => rows[0] ?? null)
            : Promise.resolve(null),
          privacyIssue.channelId
            ? tx
                .select({ visibility: channels.visibility })
                .from(channels)
                .where(and(eq(channels.id, privacyIssue.channelId), eq(channels.companyId, publication.companyId)))
                .limit(1)
                .then((rows) => rows[0] ?? null)
            : Promise.resolve(null),
        ]);
        if (
          projectRow?.visibility !== "private" &&
          channelRow?.visibility !== "private"
        ) {
          return true;
        }
      }
      // Shared channels have no bounded, authenticated recipient set. Private
      // output may leave only through a DM whose known recipients still qualify.
      if (!conversation.isDirectMessage) return false;
      const recipients = await tx.selectDistinct({ principalId: chatDeliveries.principalId }).from(chatDeliveries)
        .where(and(eq(chatDeliveries.conversationId, conversation.id), eq(chatDeliveries.companyId, publication.companyId),
          inArray(chatDeliveries.eventKind, ["message", "mention", "direct_message"])));
      if (!recipients.length || recipients.some(recipient => !recipient.principalId)) return false;
      for (const recipient of recipients) {
        const [link] = await tx.select().from(chatIdentityLinks).where(and(
          eq(chatIdentityLinks.companyId, publication.companyId), eq(chatIdentityLinks.endpointId, publication.endpointId),
          eq(chatIdentityLinks.principalId, recipient.principalId!), eq(chatIdentityLinks.status, "linked"), isNull(chatIdentityLinks.revokedAt)));
        if (!link?.paperclipUserId) return false;
        const allowed = await authorizationService(tx).decide({ actor: { type: "board", userId: link.paperclipUserId, source: "session", ignoreInstanceAdmin: true },
          action: "issue:read", resource: { type: "issue", companyId: publication.companyId, issueId: publication.issueId } });
        if (!allowed.allowed) return false;
      }
    }
  return true;
}
