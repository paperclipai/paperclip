import type { ConnectionManagementContext } from "./connection-management.js";
import { createHash } from "node:crypto";
import { boundRunIssueIdSql } from "./run-task-binding.js";
import { getActorTeamIds, safeTeamUuidSql } from "./authorization-read-scope.js";
import type { ToolApprovalClaim } from "./tool-approval-execution.js";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { PgInsertValue } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import {
  agents,
  companies,
  heartbeatRuns,
  issues,
  principalPermissionGrants,
  projects,
  routines,
  teamMembers,
  teams,
  toolAccessAuditEvents,
  toolActionRequests,
  toolApplications,
  toolCatalogEntries,
  toolCallEvents,
  toolConnections,
  toolInvocations,
  toolMcpGateways,
  toolMcpGatewayTokens,
  toolPolicies,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  toolRateLimitCounters,
} from "@paperclipai/db";
import { policyGovernsAgent } from "@paperclipai/shared";
import type {
  ToolAccessDecision,
  ToolAccessDecisionInput,
  ToolAccessReasonCode,
  ToolAccessSelector,
  ToolAuditEventType,
  CreateToolPolicy,
  DuplicateToolPolicy,
  CreateToolTrustRuleFromActionRequest,
  ReorderToolPolicies,
  RevokeToolTrustRule,
  ToolPolicyDecision,
  ToolPolicyConditions,
  UpdateToolPolicy,
  ToolRateLimitRule,
  ToolRedactedValueSummary,
  ToolTrustRuleArgumentFilters,
  ToolRiskLevel,
} from "@paperclipai/shared";
import { GITHUB_ORGANIZATION_ADVISORY_ACTION, GITHUB_REPOSITORY_ADVISORY_ACTION, isHostedGitHubToolsetConnection, toolPolicyConditionsSchema } from "@paperclipai/shared";
import {
  githubAdvisoryAccessFromPolicy,
  githubAdvisoryRepositoryFromArguments,
  isManagedGitHubAdvisoryPolicy,
  unmanagedGitHubAdvisoryPolicy,
} from "./connectors/github/advisory-access.js";
import { badRequest, conflict, notFound, unprocessable } from "../errors.js";
import {
  assertAgentAllowPolicyDoesNotPrecedeRestrictivePolicies,
  assertAgentCannotMutateRestrictivePolicy,
  assertAgentReorderDoesNotRelaxRestrictivePolicies,
} from "./tool-access/agent-policy-relaxation-guard.js";
import { isUniqueViolation } from "../db-errors.js";
import { parentRows, writeOwnedWithParentLocks } from "./parent-locked-write.js";
import {
  effectiveToolProfileBindings,
  isConnectionAccessProfile,
  profileIdsInBindingOrder,
} from "./tool-profile-binding-precedence.js";
import { recordToolRuntimeAuditWriteFailure } from "./tool-runtime-metrics.js";
import { canonicalToolArguments, readSignedToolArgumentsPayload, toolRequestIdentityHash } from "./tool-content-guards.js";
import {
  compilePolicySelector,
  indexPoliciesBySelector,
  listValues,
  type CompiledPolicySelector,
  type PolicySelectorIndex,
} from "./tool-access/policy-selector-index.js";
import {
  isConnectionBlockedForAgent,
  isProfileBindingAllowedForTrust,
  readConnectionAccessBoundaries,
  type ConnectionAccessBoundary,
} from "./tool-access/connection-access-boundary.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";
import {
  ensureToolAccessReadCacheHooks,
  readCachedToolApplicationById,
  readCachedToolApplicationsByIds,
  readCachedToolConnectionPoliciesByIds,
  readCachedToolConnectionPolicyById,
  readCachedToolProfileEntriesByProfileIds,
} from "./tool-access-read-cache.js";

class RejectedInvocationAdmission extends Error {
  constructor(readonly decision: ToolAccessDecision) {
    super(decision.explanation);
  }
}

export type ToolAccessContext = {
  companyId: string;
  actorType: "agent" | "user" | "system" | "plugin";
  actorId: string;
  agentId: string | null;
  responsibleUserId?: string | null;
  heartbeatRunId: string | null;
  issueId: string | null;
  projectId: string | null;
  routineId: string | null;
  gatewayId: string | null;
  applicationId: string | null;
  connectionId: string | null;
  catalogEntryId: string | null;
  catalogStatus: string | null;
  catalogVersionHash: string | null;
  catalogSchemaHash: string | null;
  githubAdvisoryAccessRequired?: boolean;
  providerType: string | null;
  connectionTransport: string | null;
  agentAccessConfigured: boolean;
  lowTrust?: boolean;
  applicationKey: string | null;
  upstreamToolName: string | null;
  toolName: string;
  riskLevel: ToolRiskLevel | null;
  argumentsHash: string;
  arguments: unknown;
};

type RedactionResult = {
  summary: ToolRedactedValueSummary;
  redactionPlan: { redactedFieldCount: number; redactedFields: string[] };
};

type PolicyConditionEvaluation = {
  matched: boolean;
  matchedGroups: string[];
  failedGroup?: string;
  reason?: string;
};

type TrustRuleConfig = {
  trustRule?: {
    sourceActionRequestId?: string | null;
    sourceInvocationId?: string | null;
    sourceApprovalCount?: number;
    approvalThreshold?: number;
    argumentFilters?: ToolTrustRuleArgumentFilters | null;
    expiresAt?: string | null;
    revokedAt?: string | null;
    revokedByAgentId?: string | null;
    revokedByUserId?: string | null;
    revocationReason?: string | null;
    hitCount?: number;
    lastHitAt?: string | null;
    catalogVersionHash?: string | null;
    schemaHash?: string | null;
    batchApproval?: Record<string, unknown> | null;
  };
} & Record<string, unknown>;

const SENSITIVE_KEY_RE =
  /(^|[_-])(api[_-]?key|authorization|bearer|client[_-]?secret|cookie|credential|jwt|password|private[_-]?key|refresh[_-]?token|secret|session[_-]?token|token)($|[_-])/i;
const SECRET_VALUE_RE = /\b(sk-[a-z0-9_-]{12,}|ghp_[a-z0-9_]{12,}|xox[baprs]-[a-z0-9-]{12,}|bearer\s+[a-z0-9._-]{12,})\b/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function hasOwnKeys(value: Record<string, unknown>): boolean {
  for (const key in value) {
    if (Object.hasOwn(value, key)) return true;
  }
  return false;
}

function nonBlankString(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * Reads one string field of a run's context snapshot in SQL. The snapshot can
 * hold hundreds of KB of task text, so a policy check never loads the whole
 * document. A non-string value reads as null. Runs store the snapshot as a
 * JSON object, which the run indexes on `context_snapshot ->> 'issueId'` also
 * expect.
 */
export function runContextSnapshotString(key: "issueId" | "projectId" | "routineId" | "wakeCommentId") {
  const field = sql.raw(`'${key}'`);
  return sql<string | null>`case when jsonb_typeof(${heartbeatRuns.contextSnapshot} -> ${field}) = 'string'
    then ${heartbeatRuns.contextSnapshot} ->> ${field} end`;
}

/**
 * Memo for one batch of `decide` calls that share a company, actor and run
 * context, such as one tools/list response. A listing decides every tool
 * against the same agent, run, profiles and policies, so the batch reads each
 * of those rows once instead of once per tool. The cache is a point-in-time
 * view: create one per batch and drop it with the request. Rate-limit counters
 * are never cached.
 */
export type ToolAccessDecisionCache = Map<string, Promise<unknown>>;

const PROFILE_FLAG_INCLUDE = 1;
const PROFILE_FLAG_EXCLUDE = 2;
const PROFILE_FLAG_OTHER = 4;

type CompiledProfileEntryIndex = {
  uncondApplicationId: Map<string | null, number> | null;
  uncondConnectionId: Map<string | null, number> | null;
  uncondCatalogEntryId: Map<string | null, number> | null;
  uncondToolName: Map<string | null, number> | null;
  uncondRiskLevel: Map<string | null, number> | null;
  condApplicationId: Map<string | null, Array<{ effect: string; conditions: ToolPolicyConditions }>> | null;
  condConnectionId: Map<string | null, Array<{ effect: string; conditions: ToolPolicyConditions }>> | null;
  condCatalogEntryId: Map<string | null, Array<{ effect: string; conditions: ToolPolicyConditions }>> | null;
  condToolName: Map<string | null, Array<{ effect: string; conditions: ToolPolicyConditions }>> | null;
  condRiskLevel: Map<string | null, Array<{ effect: string; conditions: ToolPolicyConditions }>> | null;
  hasConditions: boolean;
};

type EffectiveProfileState = {
  profiles: Array<typeof toolProfiles.$inferSelect>;
  effectiveProfileIds: string[];
  entries: Array<typeof toolProfileEntries.$inferSelect>;
  entriesByProfile: ReadonlyMap<string, ReadonlyArray<typeof toolProfileEntries.$inferSelect>>;
  entryConnectionIds: ReadonlySet<string>;
  hasConnectionAccessProfile: boolean;
  hasTimeWindowConditions: boolean;
};

type DecisionCacheState = {
  resolved: Map<string, unknown>;
  effectiveProfilesResolved: Map<string, EffectiveProfileState>;
  effectiveProfilesPending: Map<string, Promise<EffectiveProfileState>>;
  lastCompanyId: string | null;
  lastActiveCatalogTools: Map<string, {
    id: string;
    companyId: string;
    connectionId: string | null;
    applicationId: string | null;
    riskLevel: ToolRiskLevel | null;
    toolName: string | null;
    status: string;
    versionHash: string | null;
    schemaHash: string | null;
  }> | undefined;
  lastEnabledPolicies: PolicySelectorIndex<EnabledToolPolicy> | undefined;
  lastAgentCompanyId: string | null;
  lastAgentLookupId: string | null;
  lastAgentRows: Array<{ id: string; permissions: unknown }> | undefined;
  lastRunId: string | null;
  lastRunRows: Array<{
    companyId: string;
    agentId: string;
    responsibleUserId?: string | null;
    issueId: string | null;
    projectId: string | null;
    routineId: string | null;
    executionPolicy: unknown;
  }> | undefined;
  lastIssueId: string | null;
  lastIssueRows: Array<{ companyId: string; projectId: string | null; executionPolicy: unknown }> | undefined;
  lastProjectId: string | null;
  lastProjectRows: Array<{ companyId: string; executionWorkspacePolicy: unknown }> | undefined;
  lastRoutineId: string | null;
  lastRoutineRows: Array<{ companyId: string }> | undefined;
  lastConnectionId: string | null;
  lastConnectionRows: Array<{
    companyId: string;
    applicationId: string | null;
    enabled: boolean;
    status: string;
    transport: string;
    agentAccessConfigured: boolean;
  }> | undefined;
  lastApplicationId: string | null;
  lastApplicationRows: Array<{
    companyId: string;
    applicationKey: string | null;
    status: string;
    type: string;
  }> | undefined;
  lastBoundaryCompanyId: string | null;
  lastBoundaryAgentId: string | null;
  lastBoundaryConnectionId: string | null;
  lastBoundaryValue: ConnectionAccessBoundary | null | undefined;
  lastEffCompanyId: string | null;
  lastEffAgentId: string | null;
  lastEffResponsibleUserId: string | null;
  lastEffProjectId: string | null;
  lastEffRoutineId: string | null;
  lastEffIssueId: string | null;
  lastEffGatewayId: string | null;
  lastEffConnectionId: string | null;
  lastEffLowTrust: boolean | null;
  lastEffState: EffectiveProfileState | undefined;
  lastGrantCompanyId: string | null;
  lastGrantPrincipalType: string | null;
  lastGrantPrincipalId: string | null;
  lastGrantRows: Array<typeof principalPermissionGrants.$inferSelect> | undefined;
};

const decisionCacheStates = new WeakMap<ToolAccessDecisionCache, DecisionCacheState>();

function resetDecisionCacheState(state: DecisionCacheState): void {
  state.resolved.clear();
  state.effectiveProfilesResolved.clear();
  state.effectiveProfilesPending.clear();
  state.lastCompanyId = null;
  state.lastActiveCatalogTools = undefined;
  state.lastEnabledPolicies = undefined;
  state.lastAgentCompanyId = null;
  state.lastAgentLookupId = null;
  state.lastAgentRows = undefined;
  state.lastRunId = null;
  state.lastRunRows = undefined;
  state.lastIssueId = null;
  state.lastIssueRows = undefined;
  state.lastProjectId = null;
  state.lastProjectRows = undefined;
  state.lastRoutineId = null;
  state.lastRoutineRows = undefined;
  state.lastConnectionId = null;
  state.lastConnectionRows = undefined;
  state.lastApplicationId = null;
  state.lastApplicationRows = undefined;
  state.lastBoundaryCompanyId = null;
  state.lastBoundaryAgentId = null;
  state.lastBoundaryConnectionId = null;
  state.lastBoundaryValue = undefined;
  state.lastEffCompanyId = null;
  state.lastEffAgentId = null;
  state.lastEffResponsibleUserId = null;
  state.lastEffProjectId = null;
  state.lastEffRoutineId = null;
  state.lastEffIssueId = null;
  state.lastEffGatewayId = null;
  state.lastEffConnectionId = null;
  state.lastEffLowTrust = null;
  state.lastEffState = undefined;
  state.lastGrantCompanyId = null;
  state.lastGrantPrincipalType = null;
  state.lastGrantPrincipalId = null;
  state.lastGrantRows = undefined;
}

function getDecisionCacheState(cache: ToolAccessDecisionCache | undefined): DecisionCacheState | undefined {
  if (!cache) return undefined;
  let state = decisionCacheStates.get(cache);
  if (!state) {
    state = {
      resolved: new Map(),
      effectiveProfilesResolved: new Map(),
      effectiveProfilesPending: new Map(),
      lastCompanyId: null,
      lastActiveCatalogTools: undefined,
      lastEnabledPolicies: undefined,
      lastAgentCompanyId: null,
      lastAgentLookupId: null,
      lastAgentRows: undefined,
      lastRunId: null,
      lastRunRows: undefined,
      lastIssueId: null,
      lastIssueRows: undefined,
      lastProjectId: null,
      lastProjectRows: undefined,
      lastRoutineId: null,
      lastRoutineRows: undefined,
      lastConnectionId: null,
      lastConnectionRows: undefined,
      lastApplicationId: null,
      lastApplicationRows: undefined,
      lastBoundaryCompanyId: null,
      lastBoundaryAgentId: null,
      lastBoundaryConnectionId: null,
      lastBoundaryValue: undefined,
      lastEffCompanyId: null,
      lastEffAgentId: null,
      lastEffResponsibleUserId: null,
      lastEffProjectId: null,
      lastEffRoutineId: null,
      lastEffIssueId: null,
      lastEffGatewayId: null,
      lastEffConnectionId: null,
      lastEffLowTrust: null,
      lastEffState: undefined,
      lastGrantCompanyId: null,
      lastGrantPrincipalType: null,
      lastGrantPrincipalId: null,
      lastGrantRows: undefined,
    };
    decisionCacheStates.set(cache, state);
  } else if (cache.size === 0 && (state.resolved.size > 0 || state.effectiveProfilesResolved.size > 0)) {
    resetDecisionCacheState(state);
  }
  return state;
}

export function createToolAccessDecisionCache(): ToolAccessDecisionCache {
  return new Map();
}

/**
 * Seeds a listing's decision cache with context rows the caller already read
 * and verified in the same operation, so the listing does not read them
 * again. Each row must be exactly what the corresponding context read returns
 * for that id; an existing entry is never replaced.
 */
export function seedToolAccessDecisionCache(cache: ToolAccessDecisionCache, rows: {
  agent?: { companyId: string; agentId: string; permissions?: unknown };
  run?: { id: string; companyId: string; agentId: string; issueId: string | null; projectId: string | null; routineId: string | null; executionPolicy?: unknown };
  issue?: { id: string; companyId: string; projectId: string | null; executionPolicy?: unknown };
  project?: { id: string; companyId: string; executionWorkspacePolicy?: unknown };
  connections?: ReadonlyArray<{
    id: string;
    companyId: string;
    applicationId: string | null;
    enabled: boolean;
    status: string;
    transport: string;
    agentAccessConfigured: boolean;
  }>;
  applications?: ReadonlyArray<{
    id: string;
    companyId: string;
    applicationKey: string | null;
    status: string;
    type: string;
  }>;
  catalogEntries?: {
    companyId: string;
    entries: ReadonlyArray<{
      id: string;
      companyId: string;
      connectionId: string | null;
      applicationId: string | null;
      riskLevel: ToolRiskLevel | null;
      toolName: string | null;
      status: string;
      versionHash: string | null;
      schemaHash: string | null;
    }>;
  };
}) {
  const cacheState = getDecisionCacheState(cache);
  const seed = (key: string, value: unknown) => {
    if (!cache.has(key)) {
      cache.set(key, Promise.resolve(value));
      cacheState?.resolved.set(key, value);
    }
  };
  if (rows.agent && "permissions" in rows.agent) {
    seed(`agent:${rows.agent.companyId}:${rows.agent.agentId}`, [{
      id: rows.agent.agentId,
      permissions: rows.agent.permissions ?? null,
    }]);
  }
  if (rows.run && "executionPolicy" in rows.run) {
    const { id, ...run } = rows.run;
    seed(`run:${id}`, [{ ...run, executionPolicy: run.executionPolicy ?? null }]);
  }
  if (rows.issue && "executionPolicy" in rows.issue) {
    seed(`issue:${rows.issue.id}`, [{
      companyId: rows.issue.companyId,
      projectId: rows.issue.projectId,
      executionPolicy: rows.issue.executionPolicy ?? null,
    }]);
  }
  if (rows.project && "executionWorkspacePolicy" in rows.project) {
    seed(`project:${rows.project.id}`, [{
      companyId: rows.project.companyId,
      executionWorkspacePolicy: rows.project.executionWorkspacePolicy ?? null,
    }]);
  }
  if (rows.connections) {
    for (const connection of rows.connections) {
      seed(`connection:${connection.id}`, [{
        companyId: connection.companyId,
        applicationId: connection.applicationId,
        enabled: connection.enabled,
        status: connection.status,
        transport: connection.transport,
        agentAccessConfigured: connection.agentAccessConfigured,
      }]);
    }
  }
  if (rows.applications) {
    for (const application of rows.applications) {
      seed(`application:${application.id}`, [{
        companyId: application.companyId,
        applicationKey: application.applicationKey,
        status: application.status,
        type: application.type,
      }]);
    }
  }
  if (rows.catalogEntries) {
    const byId = new Map<string, (typeof rows.catalogEntries.entries)[number]>();
    for (const entry of rows.catalogEntries.entries) {
      byId.set(entry.id, entry);
    }
    seed(`active-catalog-tools:${rows.catalogEntries.companyId}`, byId);
  }
}

function cachedRead<T>(
  cache: ToolAccessDecisionCache | undefined,
  state: DecisionCacheState | undefined,
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  if (!cache) return read();
  const cached = cache.get(key);
  if (cached) return cached as Promise<T>;
  const pending = read().then(
    (value) => {
      if (state && cache.get(key) === pending) {
        state.resolved.set(key, value);
      }
      return value;
    },
    (error) => {
      if (cache.get(key) === pending) {
        cache.delete(key);
        state?.resolved.delete(key);
      }
      throw error;
    },
  );
  cache.set(key, pending);
  return pending;
}

// The database returns ids in this canonical form.
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const catalogEntryContextColumns = {
  id: toolCatalogEntries.id,
  companyId: toolCatalogEntries.companyId,
  connectionId: toolCatalogEntries.connectionId,
  applicationId: toolCatalogEntries.applicationId,
  riskLevel: toolCatalogEntries.riskLevel,
  toolName: toolCatalogEntries.toolName,
  status: toolCatalogEntries.status,
  versionHash: toolCatalogEntries.versionHash,
  schemaHash: toolCatalogEntries.schemaHash,
};

function stableStringify(value: unknown): string {
  if (!isRecord(value) && !Array.isArray(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

const EMPTY_OBJECT_SHA256 = sha256({});

type ConsumedRateAdmission = { policyId: string; versionHash: string; bucketKey?: string };
function ratePolicyVersionHash(policy: typeof toolPolicies.$inferSelect): string {
  return sha256({ ...policy, createdAt: policy.createdAt.toISOString(), updatedAt: policy.updatedAt.toISOString() });
}

function isoDateOrNull(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function policyConfig(policy: typeof toolPolicies.$inferSelect): TrustRuleConfig {
  return isRecord(policy.config) ? policy.config as TrustRuleConfig : {};
}

function trustRuleConfig(policy: typeof toolPolicies.$inferSelect) {
  const config = policyConfig(policy).trustRule;
  return isRecord(config) ? config : null;
}

function readPath(value: unknown, path: string): unknown {
  if (!path) return undefined;
  return path.split(".").reduce<unknown>((current, segment) => {
    if (!isRecord(current) && !Array.isArray(current)) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      return Number.isInteger(index) ? current[index] : undefined;
    }
    return current[segment];
  }, value);
}

function argumentFiltersMatch(filters: ToolTrustRuleArgumentFilters | null | undefined, ctx: ToolAccessContext): boolean {
  if (!filters || filters.allowAny === true) return true;
  if (filters.exactHash && filters.exactHash !== ctx.argumentsHash) return false;
  if (filters.allowedHashes?.length && !filters.allowedHashes.includes(ctx.argumentsHash)) return false;
  if (filters.fieldEquals) {
    for (const [path, expected] of Object.entries(filters.fieldEquals)) {
      if (stableStringify(readPath(ctx.arguments, path)) !== stableStringify(expected)) return false;
    }
  }
  if (filters.fieldNotEquals) {
    for (const [path, expected] of Object.entries(filters.fieldNotEquals)) {
      if (stableStringify(readPath(ctx.arguments, path)) === stableStringify(expected)) return false;
    }
  }
  if (filters.fieldIn) {
    for (const [path, allowedValues] of Object.entries(filters.fieldIn)) {
      const actual = stableStringify(readPath(ctx.arguments, path));
      if (!allowedValues.some((expected) => stableStringify(expected) === actual)) return false;
    }
  }
  if (filters.fieldMatches) {
    for (const [path, pattern] of Object.entries(filters.fieldMatches)) {
      const actual = readPath(ctx.arguments, path);
      if (typeof actual !== "string") return false;
      let re: RegExp;
      try {
        re = new RegExp(pattern);
      } catch {
        return false;
      }
      if (!re.test(actual)) return false;
    }
  }
  if (filters.fieldExists?.some((path) => readPath(ctx.arguments, path) === undefined)) return false;
  if (filters.fieldAbsent?.some((path) => readPath(ctx.arguments, path) !== undefined)) return false;
  return Boolean(
    filters.exactHash
    || filters.allowedHashes?.length
    || filters.fieldEquals
    || filters.fieldNotEquals
    || filters.fieldIn
    || filters.fieldMatches
    || filters.fieldExists?.length
    || filters.fieldAbsent?.length,
  );
}

function trustRuleNeedsReview(policy: typeof toolPolicies.$inferSelect, ctx: ToolAccessContext): boolean {
  const rule = trustRuleConfig(policy);
  if (!rule || !ctx.catalogEntryId) return false;
  const catalogVersionHash = typeof rule.catalogVersionHash === "string" ? rule.catalogVersionHash : null;
  const schemaHash = typeof rule.schemaHash === "string" ? rule.schemaHash : null;
  return Boolean(
    ctx.catalogStatus === "quarantined"
      || ctx.catalogStatus === "removed"
      || (catalogVersionHash && ctx.catalogVersionHash && catalogVersionHash !== ctx.catalogVersionHash)
      || (schemaHash && ctx.catalogSchemaHash && schemaHash !== ctx.catalogSchemaHash),
  );
}

function trustRuleIsActive(policy: typeof toolPolicies.$inferSelect, now = new Date()): boolean {
  const rule = trustRuleConfig(policy);
  if (!rule) return false;
  if (rule.revokedAt) return false;
  if (rule.expiresAt) {
    const expiresAt = new Date(rule.expiresAt);
    if (!Number.isNaN(expiresAt.getTime()) && expiresAt.getTime() <= now.getTime()) return false;
  }
  return true;
}

function invocationOpener(row: { actorType: string; actorId: string | null; policyExplanation: Record<string, unknown> | null }) {
  const recorded = row.policyExplanation?.sessionOpenedByUserId;
  if (typeof recorded === "string" && recorded) return recorded;
  return row.actorType === "user" && row.actorId ? row.actorId : null;
}

function sideEffectIdempotencyKey(ctx: ToolAccessContext, argumentsHash: string, version: 1 | 2 = 2): string {
  return `side_effect:${version === 2 ? "v2:" : ""}${sha256({
    ...(version === 2 ? { actorType: ctx.actorType, actorId: ctx.actorId, agentId: ctx.agentId } : {}),
    companyId: ctx.companyId,
    runId: ctx.heartbeatRunId,
    issueId: ctx.issueId,
    applicationId: ctx.applicationId,
    connectionId: ctx.connectionId,
    catalogEntryId: ctx.catalogEntryId,
    toolName: ctx.toolName,
    argumentsHash,
  })}`;
}

function auditOutcome(accessDecision: ToolAccessDecision): "pending" | "success" | "denied" | "timeout" {
  if (accessDecision.decision === "allow") return "success";
  if (accessDecision.decision === "require_approval") return "pending";
  if (accessDecision.decision === "defer_runtime") return "timeout";
  return "denied";
}

function summarizeAndRedact(value: unknown, normalizeSensitiveKeys = true): RedactionResult {
  if (value === undefined || value === null || (isRecord(value) && !hasOwnKeys(value))) {
    return {
      summary: {
        summary: "{}",
        sizeBytes: 2,
        sha256: EMPTY_OBJECT_SHA256,
        redactedFields: [],
      },
      redactionPlan: {
        redactedFieldCount: 0,
        redactedFields: [],
      },
    };
  }
  const redactedFields: string[] = [];
  const visit = (current: unknown, path: string): unknown => {
    if (typeof current === "string") {
      if (SECRET_VALUE_RE.test(current)) {
        redactedFields.push(path || "$");
        return "[REDACTED]";
      }
      return current.length > 500 ? `${current.slice(0, 500)}...[truncated]` : current;
    }
    if (Array.isArray(current)) return current.slice(0, 50).map((entry, index) => visit(entry, `${path}[${index}]`));
    if (!isRecord(current)) return current;
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(current)) {
      const nestedPath = path ? `${path}.${key}` : key;
      if (SENSITIVE_KEY_RE.test(normalizeSensitiveKeys ? key.replace(/([a-z0-9])([A-Z])/g, "$1_$2") : key)) {
        redactedFields.push(nestedPath);
        out[key] = "[REDACTED]";
      } else {
        out[key] = visit(nested, nestedPath);
      }
    }
    return out;
  };
  const redacted = visit(value ?? {}, "");
  const text = stableStringify(redacted);
  return {
    summary: {
      summary: text.length > 4000 ? `${text.slice(0, 4000)}...[truncated]` : text,
      sizeBytes: Buffer.byteLength(text),
      sha256: sha256(redacted),
      redactedFields,
    },
    redactionPlan: {
      redactedFieldCount: redactedFields.length,
      redactedFields,
    },
  };
}

function completeLegacyArguments(invocation: typeof toolInvocations.$inferSelect): { arguments: unknown } | null {
  const summary = invocation.argumentsSummary;
  if (!summary || summary.redactedFields?.length) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(summary.summary); } catch { return null; }
  // Historical previews did not record array truncation separately. At the
  // preview cap, even valid JSON cannot prove that no entries were omitted.
  const mayBeTruncated = (value: unknown): boolean => typeof value === "string"
    ? value.includes("...[truncated]")
    : Array.isArray(value) ? value.length >= 50 || value.some(mayBeTruncated)
      : isRecord(value) && Object.values(value).some(mayBeTruncated);
  return !mayBeTruncated(parsed) && sha256(parsed) === invocation.argumentsHash
    ? { arguments: parsed } : null;
}

function decision(
  kind: ToolPolicyDecision,
  reasonCode: ToolAccessReasonCode,
  explanation: string,
  effectiveProfileIds: string[],
  matchedPolicyIds: string[],
  extra: Partial<ToolAccessDecision> = {},
): ToolAccessDecision {
  return {
    decision: kind,
    allowed: kind === "allow",
    reasonCode,
    explanation,
    effectiveProfileIds,
    matchedPolicyIds,
    ...extra,
  };
}

function asToolRiskLevel(value: unknown): ToolRiskLevel | null {
  if (
    value === "low"
    || value === "medium"
    || value === "high"
    || value === "critical"
    || value === "read"
    || value === "write"
    || value === "destructive"
  ) {
    return value;
  }
  return null;
}

export function selectorMatches(selector: ToolAccessSelector | Record<string, unknown> | null | undefined, ctx: ToolAccessContext): boolean {
  if (!selector || Object.keys(selector).length === 0) return true;
  const s = selector as Record<string, unknown>;
  // Tool/action names are exact selectors. Glob-looking values are treated as literal names.
  const match = (singleKey: string, pluralKey: string, actual: string | null) => {
    const single = typeof s[singleKey] === "string" ? String(s[singleKey]) : null;
    const many = listValues(s[pluralKey]);
    return (!single || actual === single) && (many.length === 0 || Boolean(actual && many.includes(actual)));
  };
  const matchAny = (singleKey: string, pluralKey: string, actuals: Array<string | null>) => {
    const values = actuals.filter((value): value is string => Boolean(value));
    const single = typeof s[singleKey] === "string" ? String(s[singleKey]) : null;
    const many = listValues(s[pluralKey]);
    return (!single || values.includes(single)) && (many.length === 0 || many.some((value) => values.includes(value)));
  };
  return (
    match("actorType", "actorTypes", ctx.actorType) &&
    match("agentId", "agentIds", ctx.agentId) &&
    match("projectId", "projectIds", ctx.projectId) &&
    match("routineId", "routineIds", ctx.routineId) &&
    match("issueId", "issueIds", ctx.issueId) &&
    match("gatewayId", "gatewayIds", ctx.gatewayId) &&
    match("applicationId", "applicationIds", ctx.applicationId) &&
    match("connectionId", "connectionIds", ctx.connectionId) &&
    match("catalogEntryId", "catalogEntryIds", ctx.catalogEntryId) &&
    match("applicationKey", "applicationKeys", ctx.applicationKey) &&
    match("providerType", "providerTypes", ctx.providerType) &&
    matchAny("toolName", "toolNames", [ctx.toolName, ctx.upstreamToolName]) &&
    match("riskLevel", "riskLevels", ctx.riskLevel)
  );
}

function conditionRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) && Object.keys(value).length > 0 ? value : null;
}

function argumentConditionMatches(condition: Record<string, unknown>, ctx: ToolAccessContext): boolean {
  const filters: ToolTrustRuleArgumentFilters = {
    fieldEquals: conditionRecord(condition.fieldEquals) ?? undefined,
    fieldNotEquals: conditionRecord(condition.fieldNotEquals) ?? undefined,
    fieldIn: conditionRecord(condition.fieldIn) as Record<string, unknown[]> | undefined,
    fieldMatches: conditionRecord(condition.fieldMatches) as Record<string, string> | undefined,
    fieldExists: listValues(condition.fieldExists),
    fieldAbsent: listValues(condition.fieldAbsent),
  };
  return argumentFiltersMatch(filters, ctx);
}

function riskRank(value: ToolRiskLevel | null): number {
  if (value === "read" || value === "low") return 1;
  if (value === "write" || value === "medium") return 2;
  if (value === "destructive" || value === "high") return 3;
  if (value === "critical") return 4;
  return 0;
}

const LOW_TRUST_ALLOWED_GITHUB_CHAT_TOOLS = new Set([
  "begin_review",
  "submit_review",
  "comment",
  "update_comment",
  "publish_artifact",
]);

function isLowTrustReadOnlyTool(
  riskLevel: ToolRiskLevel | null,
  sideEffecting?: boolean,
): boolean {
  if (sideEffecting === true) return false;
  return riskLevel === "read" || riskLevel === "low";
}

function isLowTrustAutoAllowedTool(
  ctx: Pick<ToolAccessContext, "riskLevel" | "providerType" | "upstreamToolName">,
  sideEffecting?: boolean,
): boolean {
  if (isLowTrustReadOnlyTool(ctx.riskLevel, sideEffecting)) return true;
  return (
    ctx.providerType === "paperclip_github_chat"
    && ctx.riskLevel === "write"
    && typeof ctx.upstreamToolName === "string"
    && LOW_TRUST_ALLOWED_GITHUB_CHAT_TOOLS.has(ctx.upstreamToolName)
  );
}

function isExplicitHumanAgentToolPolicy(
  policy: Pick<typeof toolPolicies.$inferSelect, "createdByUserId" | "createdByAgentId" | "selectors">,
  ctx: Pick<ToolAccessContext, "agentId" | "connectionId" | "catalogEntryId" | "toolName" | "upstreamToolName">,
): boolean {
  if (!policy.createdByUserId || policy.createdByAgentId) return false;
  if (!ctx.agentId || !ctx.connectionId) return false;
  const s = policy.selectors ?? {};
  const agentTargeted =
    s.agentId === ctx.agentId
    || listValues(s.agentIds).includes(ctx.agentId);
  if (!agentTargeted) return false;
  const connectionTargeted =
    s.connectionId === ctx.connectionId
    || listValues(s.connectionIds).includes(ctx.connectionId);
  if (!connectionTargeted) return false;
  const catalogTargeted =
    Boolean(ctx.catalogEntryId) && (
      s.catalogEntryId === ctx.catalogEntryId
      || listValues(s.catalogEntryIds).includes(ctx.catalogEntryId!)
    );
  const toolNames = [ctx.toolName, ctx.upstreamToolName].filter((v): v is string => Boolean(v));
  const toolNameTargeted =
    (typeof s.toolName === "string" && toolNames.includes(s.toolName))
    || listValues(s.toolNames).some((name) => toolNames.includes(name));
  return catalogTargeted || toolNameTargeted;
}

function boolCondition(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function timeWindowMatches(condition: Record<string, unknown>, now: Date): boolean {
  const startAt = isoDateOrNull(condition.startAt);
  const endAt = isoDateOrNull(condition.endAt);
  if (startAt && now.getTime() < new Date(startAt).getTime()) return false;
  if (endAt && now.getTime() > new Date(endAt).getTime()) return false;

  const days = Array.isArray(condition.daysOfWeekUtc)
    ? condition.daysOfWeekUtc.filter((day): day is number => Number.isInteger(day) && day >= 0 && day <= 6)
    : [];
  if (days.length > 0 && !days.includes(now.getUTCDay())) return false;

  const startHour = typeof condition.startHourUtc === "number" ? condition.startHourUtc : null;
  const endHour = typeof condition.endHourUtc === "number" ? condition.endHourUtc : null;
  if (startHour !== null || endHour !== null) {
    const hour = now.getUTCHours();
    const start = startHour ?? 0;
    const end = endHour ?? 24;
    if (start === end) return false;
    if (start < end) {
      if (hour < start || hour >= end) return false;
    } else if (hour < start && hour >= end) {
      return false;
    }
  }
  return true;
}

export function policyConditions(policy: typeof toolPolicies.$inferSelect): ToolPolicyConditions | null {
  return isRecord(policy.conditions) && Object.keys(policy.conditions).length > 0
    ? policy.conditions as ToolPolicyConditions
    : null;
}

function conditionGroupFail(group: string, reason: string): PolicyConditionEvaluation {
  return { matched: false, matchedGroups: [], failedGroup: group, reason };
}

export function evaluatePolicyConditions(
  conditions: ToolPolicyConditions | null | undefined,
  ctx: ToolAccessContext,
  now = new Date(),
): PolicyConditionEvaluation {
  if (!conditions || Object.keys(conditions).length === 0) return { matched: true, matchedGroups: [] };
  const matchedGroups: string[] = [];

  const argumentCondition = conditionRecord(conditions.arguments ?? conditions.args);
  if (argumentCondition) {
    if (!argumentConditionMatches(argumentCondition, ctx)) {
      return conditionGroupFail("arguments", "Tool arguments did not satisfy the policy condition.");
    }
    matchedGroups.push("arguments");
  }

  if (conditions.actor) {
    if (!selectorMatches(conditions.actor, ctx)) {
      return conditionGroupFail("actor", "Actor did not satisfy the policy condition.");
    }
    matchedGroups.push("actor");
  }

  if (conditions.context) {
    const context = conditions.context as Record<string, unknown>;
    if (boolCondition(context.requireIssue) === true && !ctx.issueId) {
      return conditionGroupFail("context", "Policy condition requires issue context.");
    }
    if (boolCondition(context.requireProject) === true && !ctx.projectId) {
      return conditionGroupFail("context", "Policy condition requires project context.");
    }
    if (boolCondition(context.requireRoutine) === true && !ctx.routineId) {
      return conditionGroupFail("context", "Policy condition requires routine context.");
    }
    if (!selectorMatches(context, ctx)) {
      return conditionGroupFail("context", "Issue, project, or routine context did not satisfy the policy condition.");
    }
    matchedGroups.push("context");
  }

  if (conditions.risk) {
    const risk = conditions.risk as Record<string, unknown>;
    const levels = listValues(risk.levels).map(asToolRiskLevel).filter((level): level is ToolRiskLevel => Boolean(level));
    const max = asToolRiskLevel(risk.max);
    const isWrite = boolCondition(risk.isWrite);
    const isDestructive = boolCondition(risk.isDestructive);
    if (levels.length > 0 && (!ctx.riskLevel || !levels.includes(ctx.riskLevel))) {
      return conditionGroupFail("risk", "Tool risk level did not satisfy the policy condition.");
    }
    if (max && riskRank(ctx.riskLevel) > riskRank(max)) {
      return conditionGroupFail("risk", "Tool risk level is above the policy condition limit.");
    }
    if (isWrite !== null && ((ctx.riskLevel === "write" || ctx.riskLevel === "destructive" || ctx.riskLevel === "medium" || ctx.riskLevel === "high" || ctx.riskLevel === "critical") !== isWrite)) {
      return conditionGroupFail("risk", "Tool write capability did not satisfy the policy condition.");
    }
    if (isDestructive !== null && ((ctx.riskLevel === "destructive" || ctx.riskLevel === "high" || ctx.riskLevel === "critical") !== isDestructive)) {
      return conditionGroupFail("risk", "Tool destructive capability did not satisfy the policy condition.");
    }
    matchedGroups.push("risk");
  }

  if (conditions.credentialScope) {
    const scope = conditions.credentialScope as Record<string, unknown>;
    if (!selectorMatches(scope, ctx)) {
      return conditionGroupFail("credentialScope", "Credential scope did not satisfy the policy condition.");
    }
    if (!selectorMatches({
      applicationKey: scope.applicationKey,
      applicationKeys: scope.applicationKeys,
      providerType: scope.providerType,
      providerTypes: scope.providerTypes,
    }, ctx)) {
      return conditionGroupFail("credentialScope", "Credential provider did not satisfy the policy condition.");
    }
    matchedGroups.push("credentialScope");
  }

  if (conditions.trustBoundary) {
    const boundary = conditions.trustBoundary as Record<string, unknown>;
    if (!selectorMatches({
      applicationKey: boundary.applicationKey,
      applicationKeys: boundary.applicationKeys,
      providerType: boundary.providerType,
      providerTypes: boundary.providerTypes,
    }, ctx)) {
      return conditionGroupFail("trustBoundary", "Trust boundary did not satisfy the policy condition.");
    }
    if (boolCondition(boundary.remoteHttpOnly) === true && ctx.providerType !== "mcp_remote_http") {
      return conditionGroupFail("trustBoundary", "Policy condition requires a remote HTTP MCP tool.");
    }
    if (boolCondition(boundary.paperclipSelfOnly) === true && ctx.providerType !== "paperclip_self") {
      return conditionGroupFail("trustBoundary", "Policy condition requires a Paperclip self tool.");
    }
    matchedGroups.push("trustBoundary");
  }

  if (conditions.timeWindow) {
    if (!timeWindowMatches(conditions.timeWindow as Record<string, unknown>, now)) {
      return conditionGroupFail("timeWindow", "Current UTC time is outside the policy condition window.");
    }
    matchedGroups.push("timeWindow");
  }

  return { matched: true, matchedGroups };
}

type EnabledToolPolicy = {
  policy: typeof toolPolicies.$inferSelect;
  selector: CompiledPolicySelector;
  conditions: ToolPolicyConditions | null;
  conditionsCheck?: ReturnType<typeof toolPolicyConditionsSchema.safeParse>;
};

/**
 * Compiles a company's enabled policies, already in priority and createdAt
 * order, once per decision batch: selectors are parsed once and policies are
 * indexed so that each decision checks only the policies that can match it.
 */
export function indexEnabledToolPolicies(
  policies: ReadonlyArray<typeof toolPolicies.$inferSelect>,
): PolicySelectorIndex<EnabledToolPolicy> {
  return indexPoliciesBySelector(
    policies.map((policy) => ({ policy, selector: compilePolicySelector(policy.selectors), conditions: policyConditions(policy) })),
    (entry) => entry.selector,
  );
}

export type EnabledToolPolicyMatch =
  | { unsupportedConditions: { policy: typeof toolPolicies.$inferSelect; issues: Array<{ path: string; message: string }> } }
  | { matching: Array<{ policy: typeof toolPolicies.$inferSelect; conditionEvaluation: PolicyConditionEvaluation }> };

/**
 * The enabled policies that apply to one call, in evaluation order. The first
 * selected policy with conditions the runtime cannot evaluate wins over every
 * match, so the caller denies the call.
 */
export function matchEnabledToolPolicies(
  index: PolicySelectorIndex<EnabledToolPolicy>,
  ctx: ToolAccessContext,
): EnabledToolPolicyMatch {
  const selected = index.candidates(ctx).filter((entry) =>
    !isManagedGitHubAdvisoryPolicy(entry.policy.config) && entry.selector.matches(ctx));
  for (const entry of selected) {
    if (!entry.conditions) continue;
    entry.conditionsCheck ??= toolPolicyConditionsSchema.safeParse(entry.conditions);
    if (!entry.conditionsCheck.success) {
      return {
        unsupportedConditions: {
          policy: entry.policy,
          issues: entry.conditionsCheck.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
        },
      };
    }
  }
  const matching = [];
  for (const { policy, conditions } of selected) {
    const conditionEvaluation = evaluatePolicyConditions(conditions, ctx);
    if (conditionEvaluation.matched) matching.push({ policy, conditionEvaluation });
  }
  return { matching };
}

const EMPTY_PROFILE_ENTRIES_BY_PROFILE: ReadonlyMap<string, ReadonlyArray<typeof toolProfileEntries.$inferSelect>> = new Map();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const COMPILED_PROFILE_ENTRY_THRESHOLD = 3;
const compiledProfileEntryIndices = new WeakMap<
  ReadonlyMap<string, ReadonlyArray<typeof toolProfileEntries.$inferSelect>>,
  Map<string, CompiledProfileEntryIndex | null>
>();

function entryHasTimeWindowCondition(entry: typeof toolProfileEntries.$inferSelect): boolean {
  return isRecord(entry.conditions) && Boolean(entry.conditions.timeWindow);
}

function createEmptyCompiledProfileEntryIndex(): CompiledProfileEntryIndex {
  return {
    uncondApplicationId: null,
    uncondConnectionId: null,
    uncondCatalogEntryId: null,
    uncondToolName: null,
    uncondRiskLevel: null,
    condApplicationId: null,
    condConnectionId: null,
    condCatalogEntryId: null,
    condToolName: null,
    condRiskLevel: null,
    hasConditions: false,
  };
}

const EMPTY_COMPILED_PROFILE_ENTRY_INDEX = createEmptyCompiledProfileEntryIndex();

function addEntryToCompiledIndex(
  index: CompiledProfileEntryIndex,
  entry: typeof toolProfileEntries.$inferSelect,
): void {
  const conditions = isRecord(entry.conditions) && hasOwnKeys(entry.conditions)
    ? entry.conditions as ToolPolicyConditions
    : null;

  if (!conditions) {
    const flag = entry.effect === "exclude"
      ? PROFILE_FLAG_EXCLUDE
      : entry.effect === "include"
      ? PROFILE_FLAG_INCLUDE
      : PROFILE_FLAG_OTHER;
    let map: Map<string | null, number>;
    let key: string | null;
    if (entry.selectorType === "catalog_entry") {
      map = index.uncondCatalogEntryId ?? (index.uncondCatalogEntryId = new Map());
      key = entry.catalogEntryId;
    } else if (entry.selectorType === "tool_name") {
      map = index.uncondToolName ?? (index.uncondToolName = new Map());
      key = entry.toolName;
    } else if (entry.selectorType === "connection") {
      map = index.uncondConnectionId ?? (index.uncondConnectionId = new Map());
      key = entry.connectionId;
    } else if (entry.selectorType === "application") {
      map = index.uncondApplicationId ?? (index.uncondApplicationId = new Map());
      key = entry.applicationId;
    } else if (entry.selectorType === "risk_level") {
      map = index.uncondRiskLevel ?? (index.uncondRiskLevel = new Map());
      key = entry.riskLevel;
    } else {
      return;
    }
    const prev = map.get(key);
    map.set(key, prev === undefined ? flag : prev | flag);
    return;
  }

  let map: Map<string | null, Array<{ effect: string; conditions: ToolPolicyConditions }>>;
  let key: string | null;
  if (entry.selectorType === "catalog_entry") {
    map = index.condCatalogEntryId ?? (index.condCatalogEntryId = new Map());
    key = entry.catalogEntryId;
  } else if (entry.selectorType === "tool_name") {
    map = index.condToolName ?? (index.condToolName = new Map());
    key = entry.toolName;
  } else if (entry.selectorType === "connection") {
    map = index.condConnectionId ?? (index.condConnectionId = new Map());
    key = entry.connectionId;
  } else if (entry.selectorType === "application") {
    map = index.condApplicationId ?? (index.condApplicationId = new Map());
    key = entry.applicationId;
  } else if (entry.selectorType === "risk_level") {
    map = index.condRiskLevel ?? (index.condRiskLevel = new Map());
    key = entry.riskLevel;
  } else {
    return;
  }
  index.hasConditions = true;
  const list = map.get(key);
  const item = { effect: entry.effect, conditions };
  if (list) {
    list.push(item);
  } else {
    map.set(key, [item]);
  }
}

function evalConditionalListForPermit(
  list: ReadonlyArray<{ effect: string; conditions: ToolPolicyConditions }> | undefined,
  ctx: ToolAccessContext,
  included: boolean,
): number {
  if (!list) return included ? 1 : 0;
  let inc = included;
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]!;
    if (item.effect === "exclude") {
      if (evaluatePolicyConditions(item.conditions, ctx).matched) return -1;
    } else if (item.effect === "include" && !inc) {
      if (evaluatePolicyConditions(item.conditions, ctx).matched) inc = true;
    }
  }
  return inc ? 1 : 0;
}

function evalConditionalListAnyMatch(
  list: ReadonlyArray<{ effect: string; conditions: ToolPolicyConditions }> | undefined,
  ctx: ToolAccessContext,
): boolean {
  if (!list) return false;
  for (let i = 0; i < list.length; i += 1) {
    if (evaluatePolicyConditions(list[i]!.conditions, ctx).matched) return true;
  }
  return false;
}

function compiledIndexPermitsTool(
  defaultActionAllow: boolean,
  index: CompiledProfileEntryIndex,
  ctx: ToolAccessContext,
): boolean {
  let included = defaultActionAllow;

  if (index.uncondCatalogEntryId !== null) {
    const flags = index.uncondCatalogEntryId.get(ctx.catalogEntryId);
    if (flags !== undefined) {
      if ((flags & PROFILE_FLAG_EXCLUDE) !== 0) return false;
      if ((flags & PROFILE_FLAG_INCLUDE) !== 0) included = true;
    }
  }
  if (index.uncondToolName !== null) {
    const flags = index.uncondToolName.get(ctx.toolName);
    if (flags !== undefined) {
      if ((flags & PROFILE_FLAG_EXCLUDE) !== 0) return false;
      if ((flags & PROFILE_FLAG_INCLUDE) !== 0) included = true;
    }
  }
  if (index.uncondConnectionId !== null) {
    const flags = index.uncondConnectionId.get(ctx.connectionId);
    if (flags !== undefined) {
      if ((flags & PROFILE_FLAG_EXCLUDE) !== 0) return false;
      if ((flags & PROFILE_FLAG_INCLUDE) !== 0) included = true;
    }
  }
  if (index.uncondApplicationId !== null) {
    const flags = index.uncondApplicationId.get(ctx.applicationId);
    if (flags !== undefined) {
      if ((flags & PROFILE_FLAG_EXCLUDE) !== 0) return false;
      if ((flags & PROFILE_FLAG_INCLUDE) !== 0) included = true;
    }
  }
  if (index.uncondRiskLevel !== null) {
    const flags = index.uncondRiskLevel.get(ctx.riskLevel);
    if (flags !== undefined) {
      if ((flags & PROFILE_FLAG_EXCLUDE) !== 0) return false;
      if ((flags & PROFILE_FLAG_INCLUDE) !== 0) included = true;
    }
  }

  if (index.hasConditions) {
    if (index.condCatalogEntryId !== null) {
      const r = evalConditionalListForPermit(index.condCatalogEntryId.get(ctx.catalogEntryId), ctx, included);
      if (r < 0) return false;
      included = r === 1;
    }
    if (index.condToolName !== null) {
      const r = evalConditionalListForPermit(index.condToolName.get(ctx.toolName), ctx, included);
      if (r < 0) return false;
      included = r === 1;
    }
    if (index.condConnectionId !== null) {
      const r = evalConditionalListForPermit(index.condConnectionId.get(ctx.connectionId), ctx, included);
      if (r < 0) return false;
      included = r === 1;
    }
    if (index.condApplicationId !== null) {
      const r = evalConditionalListForPermit(index.condApplicationId.get(ctx.applicationId), ctx, included);
      if (r < 0) return false;
      included = r === 1;
    }
    if (index.condRiskLevel !== null) {
      const r = evalConditionalListForPermit(index.condRiskLevel.get(ctx.riskLevel), ctx, included);
      if (r < 0) return false;
      included = r === 1;
    }
  }

  return included;
}

function compiledIndexHasMatchingEntry(
  index: CompiledProfileEntryIndex,
  ctx: ToolAccessContext,
): boolean {
  if (index.uncondCatalogEntryId !== null && index.uncondCatalogEntryId.has(ctx.catalogEntryId)) return true;
  if (index.uncondToolName !== null && index.uncondToolName.has(ctx.toolName)) return true;
  if (index.uncondConnectionId !== null && index.uncondConnectionId.has(ctx.connectionId)) return true;
  if (index.uncondApplicationId !== null && index.uncondApplicationId.has(ctx.applicationId)) return true;
  if (index.uncondRiskLevel !== null && index.uncondRiskLevel.has(ctx.riskLevel)) return true;
  if (index.hasConditions) {
    if (index.condCatalogEntryId !== null && evalConditionalListAnyMatch(index.condCatalogEntryId.get(ctx.catalogEntryId), ctx)) return true;
    if (index.condToolName !== null && evalConditionalListAnyMatch(index.condToolName.get(ctx.toolName), ctx)) return true;
    if (index.condConnectionId !== null && evalConditionalListAnyMatch(index.condConnectionId.get(ctx.connectionId), ctx)) return true;
    if (index.condApplicationId !== null && evalConditionalListAnyMatch(index.condApplicationId.get(ctx.applicationId), ctx)) return true;
    if (index.condRiskLevel !== null && evalConditionalListAnyMatch(index.condRiskLevel.get(ctx.riskLevel), ctx)) return true;
  }
  return false;
}

function getOrCompileProfileEntryIndex(
  compiledByProfile: Map<string, CompiledProfileEntryIndex | null>,
  profileId: string,
  entries: ReadonlyArray<typeof toolProfileEntries.$inferSelect> | undefined,
): CompiledProfileEntryIndex | null {
  const existing = compiledByProfile.get(profileId);
  if (existing !== undefined) return existing;
  if (!entries || entries.length < COMPILED_PROFILE_ENTRY_THRESHOLD) {
    compiledByProfile.set(profileId, null);
    return null;
  }
  const compiled = createEmptyCompiledProfileEntryIndex();
  for (let i = 0; i < entries.length; i += 1) {
    addEntryToCompiledIndex(compiled, entries[i]!);
  }
  compiledByProfile.set(profileId, compiled);
  return compiled;
}

function anyProfileEntriesMatch(
  profiles: ReadonlyArray<typeof toolProfiles.$inferSelect>,
  entriesByProfile: ReadonlyMap<string, ReadonlyArray<typeof toolProfileEntries.$inferSelect>>,
  ctx: ToolAccessContext,
): boolean {
  if (entriesByProfile.size === 0) return false;
  const compiledByProfile = compiledProfileEntryIndices.get(entriesByProfile);
  if (compiledByProfile) {
    for (let i = 0; i < profiles.length; i += 1) {
      const profileId = profiles[i]!.id;
      const list = entriesByProfile.get(profileId);
      if (!list || list.length === 0) continue;
      const compiled = getOrCompileProfileEntryIndex(compiledByProfile, profileId, list);
      if (compiled) {
        if (compiledIndexHasMatchingEntry(compiled, ctx)) return true;
      } else {
        for (let j = 0; j < list.length; j += 1) {
          if (profileEntryMatches(list[j]!, ctx)) return true;
        }
      }
    }
    return false;
  }
  for (let i = 0; i < profiles.length; i += 1) {
    const list = entriesByProfile.get(profiles[i]!.id);
    if (!list) continue;
    for (let j = 0; j < list.length; j += 1) {
      if (profileEntryMatches(list[j]!, ctx)) return true;
    }
  }
  return false;
}

export function indexProfileEntriesByProfile(
  entries: ReadonlyArray<typeof toolProfileEntries.$inferSelect>,
): ReadonlyMap<string, ReadonlyArray<typeof toolProfileEntries.$inferSelect>> {
  if (entries.length === 0) return EMPTY_PROFILE_ENTRIES_BY_PROFILE;
  const entriesByProfile = new Map<string, Array<typeof toolProfileEntries.$inferSelect>>();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const list = entriesByProfile.get(entry.profileId);
    if (list) {
      list.push(entry);
    } else {
      entriesByProfile.set(entry.profileId, [entry]);
    }
  }
  compiledProfileEntryIndices.set(entriesByProfile, new Map());
  return entriesByProfile;
}

function profileEntryMatches(entry: typeof toolProfileEntries.$inferSelect, ctx: ToolAccessContext): boolean {
  const selected = entry.selectorType === "application" ? entry.applicationId === ctx.applicationId
    : entry.selectorType === "connection" ? entry.connectionId === ctx.connectionId
    : entry.selectorType === "catalog_entry" ? entry.catalogEntryId === ctx.catalogEntryId
    : entry.selectorType === "tool_name" ? entry.toolName === ctx.toolName
    : entry.selectorType === "risk_level" ? entry.riskLevel === ctx.riskLevel : false;
  if (!selected) return false;
  const conditions = isRecord(entry.conditions) ? entry.conditions as ToolPolicyConditions : null;
  if (!conditions) return true;
  return evaluatePolicyConditions(conditions, ctx).matched;
}

export function profilePermitsTool(
  profile: typeof toolProfiles.$inferSelect,
  entries: ReadonlyArray<typeof toolProfileEntries.$inferSelect> | undefined,
  ctx: ToolAccessContext,
): boolean {
  let included = profile.defaultAction === "allow";
  if (entries) {
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      if (!profileEntryMatches(entry, ctx)) continue;
      if (entry.effect === "exclude") return false;
      if (entry.effect === "include") included = true;
    }
  }
  return included;
}

export function selectPermittingProfiles(
  profiles: ReadonlyArray<typeof toolProfiles.$inferSelect>,
  entriesByProfile: ReadonlyMap<string, ReadonlyArray<typeof toolProfileEntries.$inferSelect>>,
  ctx: ToolAccessContext,
): Array<typeof toolProfiles.$inferSelect> {
  const permitting: Array<typeof toolProfiles.$inferSelect> = [];
  if (entriesByProfile.size === 0) {
    for (let index = 0; index < profiles.length; index += 1) {
      const profile = profiles[index]!;
      if (profile.defaultAction === "allow") permitting.push(profile);
    }
    return permitting;
  }
  const compiledByProfile = compiledProfileEntryIndices.get(entriesByProfile);
  if (compiledByProfile) {
    for (let index = 0; index < profiles.length; index += 1) {
      const profile = profiles[index]!;
      let compiled = compiledByProfile.get(profile.id);
      if (compiled === undefined) {
        const entries = entriesByProfile.get(profile.id);
        if (!entries || entries.length === 0) {
          compiledByProfile.set(profile.id, EMPTY_COMPILED_PROFILE_ENTRY_INDEX);
          if (profile.defaultAction === "allow") permitting.push(profile);
          continue;
        }
        compiled = getOrCompileProfileEntryIndex(compiledByProfile, profile.id, entries);
      }
      if (compiled === EMPTY_COMPILED_PROFILE_ENTRY_INDEX) {
        if (profile.defaultAction === "allow") permitting.push(profile);
        continue;
      }
      const permitted = compiled
        ? compiledIndexPermitsTool(profile.defaultAction === "allow", compiled, ctx)
        : profilePermitsTool(profile, entriesByProfile.get(profile.id), ctx);
      if (permitted) {
        permitting.push(profile);
      }
    }
    return permitting;
  }
  for (let index = 0; index < profiles.length; index += 1) {
    const profile = profiles[index]!;
    if (profilePermitsTool(profile, entriesByProfile.get(profile.id), ctx)) {
      permitting.push(profile);
    }
  }
  return permitting;
}

function targetMatches(
  binding: typeof toolProfileBindings.$inferSelect,
  ctx: ToolAccessContext,
  agentTeamIds?: ReadonlySet<string>,
): boolean {
  if (binding.targetType === "company") return binding.targetId === ctx.companyId;
  if (binding.targetType === "agent") return binding.targetId === ctx.agentId;
  if (binding.targetType === "team") return Boolean(agentTeamIds?.has(binding.targetId));
  if (binding.targetType === "project") return binding.targetId === ctx.projectId;
  if (binding.targetType === "routine") return binding.targetId === ctx.routineId;
  if (binding.targetType === "issue") return binding.targetId === ctx.issueId;
  if (binding.targetType === "gateway") return binding.targetId === ctx.gatewayId;
  return false;
}

function rateLimitRule(policy: typeof toolPolicies.$inferSelect): ToolRateLimitRule | null {
  const config = isRecord(policy.config) ? policy.config : {};
  const raw = isRecord(config.rateLimit) ? config.rateLimit : config;
  const limit = typeof raw.limit === "number" ? raw.limit : null;
  const windowSeconds = typeof raw.windowSeconds === "number" ? raw.windowSeconds : null;
  if (!limit || !windowSeconds || limit <= 0 || windowSeconds <= 0) return null;
  return {
    limit: Math.floor(limit),
    windowSeconds: Math.floor(windowSeconds),
    keyBy: Array.isArray(raw.keyBy)
      ? raw.keyBy.filter((item): item is NonNullable<ToolRateLimitRule["keyBy"]>[number] => typeof item === "string")
      : undefined,
  };
}

function assertGenericPolicyType(policyType: string) {
  if (policyType === "trust_rule") {
    throw unprocessable("Trust rules are managed through the trust-rule promotion and revoke endpoints");
  }
  if (policyType === "redact" || policyType === "validate") {
    throw unprocessable(`Tool policy type '${policyType}' is not supported at runtime`);
  }
}

function isSafePolicyRegex(pattern: string): boolean {
  if (pattern.length > 256) return false;
  if (/\\[1-9]/.test(pattern)) return false;
  if (/(^|[^\\])\|/.test(pattern)) return false;
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/.test(pattern)) return false;
  return true;
}

function assertSupportedPolicyConditions(conditions: Record<string, unknown> | null | undefined) {
  if (!conditions || Object.keys(conditions).length === 0) return;
  const parsed = toolPolicyConditionsSchema.safeParse(conditions);
  if (!parsed.success) {
    throw unprocessable("Tool policy conditions include unsupported runtime semantics", {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    });
  }
  const fieldMatches = parsed.data.arguments?.fieldMatches;
  if (fieldMatches) {
    for (const pattern of Object.values(fieldMatches)) {
      if (!isSafePolicyRegex(pattern)) {
        throw unprocessable("Tool policy fieldMatches includes an unsafe regular expression");
      }
    }
  }
}

function unsupportedRuntimePolicyType(policyType: string) {
  return policyType === "redact" || policyType === "validate";
}

function hasConfig(config: Record<string, unknown> | null | undefined) {
  return Boolean(config && Object.keys(config).length > 0);
}

function assertSupportedGenericPolicyShape(
  policyType: string,
  conditions: Record<string, unknown> | null | undefined,
  config: Record<string, unknown> | null | undefined,
) {
  assertGenericPolicyType(policyType);
  assertSupportedPolicyConditions(conditions);
  if (isManagedGitHubAdvisoryPolicy(config)) {
    throw unprocessable("Repository advisory access must be configured on the GitHub connection");
  }
  if (policyType !== "rate_limit" && hasConfig(config)) {
    throw unprocessable(`Tool policy type '${policyType}' does not support config`);
  }
  if (policyType === "rate_limit") {
    const raw = isRecord(config?.rateLimit) ? config.rateLimit : config;
    const limit = isRecord(raw) && typeof raw.limit === "number" ? raw.limit : null;
    const windowSeconds = isRecord(raw) && typeof raw.windowSeconds === "number" ? raw.windowSeconds : null;
    if (!limit || !windowSeconds || limit <= 0 || windowSeconds <= 0) {
      throw unprocessable("Rate-limit policy config requires positive numeric limit and windowSeconds");
    }
  }
}

async function getGenericPolicyRow(db: Pick<Db, "select">, companyId: string, policyId: string) {
  const [policy] = await db
    .select()
    .from(toolPolicies)
    .where(and(
      eq(toolPolicies.id, policyId),
      eq(toolPolicies.companyId, companyId),
      ne(toolPolicies.policyType, "trust_rule"),
      unmanagedGitHubAdvisoryPolicy,
    ))
    .limit(1);
  if (!policy) throw notFound("Tool policy not found");
  return policy;
}

function windowKind(windowSeconds: number): "minute" | "hour" | "day" | "month" {
  if (windowSeconds <= 60) return "minute";
  if (windowSeconds <= 3600) return "hour";
  if (windowSeconds <= 86400) return "day";
  return "month";
}

function windowStart(now: Date, windowSeconds: number): Date {
  return new Date(Math.floor(now.getTime() / (windowSeconds * 1000)) * windowSeconds * 1000);
}

function rateBucket(rule: ToolRateLimitRule, ctx: ToolAccessContext): string {
  const parts = rule.keyBy?.length ? rule.keyBy : ["company", "agent", "connection", "tool"] as const;
  return parts.map((part) => {
    if (part === "company") return `company:${ctx.companyId}`;
    if (part === "agent") return `agent:${ctx.agentId ?? "none"}`;
    if (part === "application") return `application:${ctx.applicationId ?? "none"}`;
    if (part === "connection") return `connection:${ctx.connectionId ?? "none"}`;
    return `tool:${ctx.toolName}`;
  }).join("|");
}

// Grant scope keys that name which tools the grant covers: an action, a
// connection or an application. Context keys such as agentId or projectId only
// narrow when the grant applies, so a grant with only those still covers every
// tool and does not count as a choice about one connection's actions.
const TOOL_GRANT_TARGET_SCOPE_KEYS = new Set([
  "allow",
  "toolName", "toolNames",
  "catalogEntryId", "catalogEntryIds",
  "connectionId", "connectionIds",
  "applicationId", "applicationIds",
  "applicationKey", "applicationKeys",
]);

function isToolTargetedGrant(scope: unknown) {
  return isRecord(scope) && Object.keys(scope).some((key) => TOOL_GRANT_TARGET_SCOPE_KEYS.has(key));
}

function scopeAllowsTool(scope: Record<string, unknown> | null, ctx: ToolAccessContext) {
  if (scope === null || scope === undefined) return true;
  if (!isRecord(scope)) return false;
  if (Object.keys(scope).length === 0) return true;
  const { allow, ...selectors } = scope;
  if (Object.hasOwn(scope, "allow")) {
    const values = typeof allow === "string" ? [allow] : allow;
    if (!Array.isArray(values) || values.length === 0 ||
        !values.every((value) => typeof value === "string" && value.trim().length > 0)) return false;
    if (!values.includes(`tool:${ctx.toolName}`) &&
        !(ctx.upstreamToolName && values.includes(`tool:${ctx.upstreamToolName}`)) &&
        !(ctx.connectionId && values.includes(`connection:${ctx.connectionId}`)) &&
        !(ctx.applicationId && values.includes(`application:${ctx.applicationId}`))) return false;
  }
  // Grant restrictions must all be understood and match. The permissive policy
  // selector matcher cannot validate untrusted or historical grant JSON itself.
  const keys = new Set([
    "actorType", "agentId", "projectId", "routineId", "issueId", "gatewayId",
    "applicationId", "connectionId", "catalogEntryId", "applicationKey",
    "providerType", "toolName", "riskLevel",
  ]);
  for (const [key, value] of Object.entries(selectors)) {
    if (keys.has(key)) {
      if (typeof value !== "string" || value.trim().length === 0) return false;
    } else if (key.endsWith("s") && keys.has(key.slice(0, -1))) {
      if (!Array.isArray(value) || value.length === 0 ||
          !value.every((entry) => typeof entry === "string" && entry.trim().length > 0)) return false;
    } else return false;
  }
  return selectorMatches(selectors, ctx);
}

export { policyGovernsAgent };

/**
 * Filters a company's ordered visible policy list to enabled policies governing
 * `agentId`, preserving each policy's 1-based company-wide priority `order`.
 */
export function filterPoliciesForAgent<
  T extends {
    enabled: boolean;
    selectors?: Record<string, unknown> | null;
    conditions?: Record<string, unknown> | null;
  },
>(policies: T[], agentId: string): Array<T & { order: number }> {
  const result: Array<T & { order: number }> = [];
  for (let index = 0; index < policies.length; index += 1) {
    const policy = policies[index]!;
    if (policy.enabled && policyGovernsAgent(policy, agentId)) {
      result.push({ ...policy, order: index + 1 });
    }
  }
  return result;
}

/**
 * The context an uncached decision loaded for one input. Pass it to
 * `recordInvocation` or `writeAudit` for the same input object so they record
 * the context the decision was made on instead of reading it again. A handle
 * for any other input object is ignored.
 */
export type DecidedToolAccessContext = {
  readonly input: ToolAccessDecisionInput;
  /** @internal */
  readonly loaded: unknown;
};

const TOOL_POLICY_COMPANY_NAME_UNIQUE = "tool_policies_company_name_uq";

export function toolAccessPolicyService(db: Pick<Db, "select" | "insert" | "update" | "delete" | "transaction">, options: { toolActionSigningSecret?: string } = {}) {
  ensureToolAccessReadCacheHooks(db);
  async function decidedOrLoadedContext(input: ToolAccessDecisionInput, decided?: DecidedToolAccessContext) {
    if (decided?.input === input) return decided.loaded as Awaited<ReturnType<typeof loadContext>>;
    return loadContext(input);
  }

  async function listPolicies(companyId: string) {
    return db
      .select()
      .from(toolPolicies)
      .where(and(eq(toolPolicies.companyId, companyId), ne(toolPolicies.policyType, "trust_rule"), unmanagedGitHubAdvisoryPolicy))
      .orderBy(asc(toolPolicies.priority), desc(toolPolicies.updatedAt));
  }

  async function lockCompanyToolPolicies(tx: Pick<Db, "execute">, companyId: string) {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`tool_policies:${companyId}`}, 0))`,
    );
  }

  async function reorderPolicies(companyId: string, body: ReorderToolPolicies, managementContext?: ConnectionManagementContext) {
    const uniquePolicyIds = [...new Set(body.policyIds)];
    if (uniquePolicyIds.length !== body.policyIds.length) {
      throw badRequest("policyIds must not contain duplicates");
    }

    await managementContext?.reauthorize();
    return db.transaction(async (tx) => {
      await lockCompanyToolPolicies(tx, companyId);
      const rows = await tx
        .select()
        .from(toolPolicies)
        .where(and(
          eq(toolPolicies.companyId, companyId),
          ne(toolPolicies.policyType, "trust_rule"),
          unmanagedGitHubAdvisoryPolicy,
        ))
        .orderBy(toolPolicies.id)
        .for("no key update");
      const byId = new Map(rows.map((row) => [row.id, row]));
      const missingIds = uniquePolicyIds.filter((id) => !byId.has(id));
      if (missingIds.length > 0) {
        throw unprocessable("All reordered policies must belong to the company", { missingPolicyIds: missingIds });
      }
      if (uniquePolicyIds.length !== rows.length) {
        throw unprocessable("Reorder must include every non-trust policy for the company", {
          expectedPolicyCount: rows.length,
          receivedPolicyCount: uniquePolicyIds.length,
        });
      }
      assertAgentReorderDoesNotRelaxRestrictivePolicies(
        uniquePolicyIds.map((id) => byId.get(id)!),
        managementContext,
      );

      const now = new Date();
      await tx.execute(sql`UPDATE tool_policies
        SET priority = (requested.ordinality * 100)::integer, updated_at = ${now.toISOString()}
        FROM jsonb_array_elements_text(${JSON.stringify(uniquePolicyIds)}::jsonb)
          WITH ORDINALITY AS requested(id, ordinality)
        WHERE tool_policies.company_id = ${companyId} AND tool_policies.id = requested.id::uuid`);
      return tx
        .select()
        .from(toolPolicies)
        .where(and(eq(toolPolicies.companyId, companyId), ne(toolPolicies.policyType, "trust_rule"), unmanagedGitHubAdvisoryPolicy))
        .orderBy(asc(toolPolicies.priority), desc(toolPolicies.updatedAt));
    });
  }

  async function duplicatePolicy(input: {
    companyId: string;
    policyId: string;
    body: DuplicateToolPolicy;
    actor?: { agentId?: string | null; userId?: string | null };
    managementContext?: ConnectionManagementContext;
  }) {
    const existing = await getGenericPolicyRow(db, input.companyId, input.policyId);
    assertSupportedGenericPolicyShape(existing.policyType, existing.conditions ?? null, existing.config ?? null);
    const rows = await db
      .select({ name: toolPolicies.name })
      .from(toolPolicies)
      .where(eq(toolPolicies.companyId, input.companyId));
    const names = new Set(rows.map((row) => row.name));
    let name = input.body.name?.trim() || `${existing.name} copy`;
    if (names.has(name)) {
      const baseName = name;
      let suffix = 2;
      while (names.has(`${baseName} ${suffix}`)) suffix += 1;
      name = `${baseName} ${suffix}`;
    }
    await input.managementContext?.reauthorize();
    const now = new Date();
    const [policy] = await db
      .insert(toolPolicies)
      .values({
        companyId: existing.companyId,
        name,
        description: existing.description,
        policyType: existing.policyType,
        priority: existing.priority + 1,
        enabled: false,
        selectors: existing.selectors ?? {},
        conditions: existing.conditions ?? null,
        config: existing.config ?? null,
        createdByAgentId: input.actor?.agentId ?? null,
        createdByUserId: input.actor?.userId ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return policy;
  }

  async function createPolicy(
    companyId: string,
    body: CreateToolPolicy,
    actor?: { agentId?: string | null; userId?: string | null },
    managementContext?: ConnectionManagementContext,
  ) {
    assertSupportedGenericPolicyShape(body.policyType, body.conditions ?? null, body.config ?? null);
    await managementContext?.reauthorize();
    return db.transaction(async (tx) => {
      await lockCompanyToolPolicies(tx, companyId);
      await assertAgentAllowPolicyDoesNotPrecedeRestrictivePolicies(tx, {
        companyId,
        policyType: body.policyType,
        enabled: body.enabled ?? true,
        priority: body.priority ?? 100,
        selectors: body.selectors ?? {},
        managementContext,
        actor,
      });
      const now = new Date();
      const [policy] = await tx
        .insert(toolPolicies)
        .values({
          companyId,
          name: body.name,
          description: body.description ?? null,
          policyType: body.policyType,
          priority: body.priority ?? 100,
          enabled: body.enabled ?? true,
          selectors: body.selectors ?? {},
          conditions: body.conditions ?? null,
          config: body.config ?? null,
          createdByAgentId: actor?.agentId ?? null,
          createdByUserId: actor?.userId ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return policy;
    });
  }

  async function updatePolicy(input: {
    companyId: string;
    policyId: string;
    body: UpdateToolPolicy;
    managementContext?: ConnectionManagementContext;
  }) {
    await input.managementContext?.reauthorize();
    return db.transaction(async (tx) => {
      await lockCompanyToolPolicies(tx, input.companyId);
      const existing = await getGenericPolicyRow(tx as unknown as Db, input.companyId, input.policyId);
      assertAgentCannotMutateRestrictivePolicy(existing.policyType, input.managementContext);
      const nextPolicyType = input.body.policyType ?? existing.policyType;
      const nextConditions = input.body.conditions !== undefined ? input.body.conditions ?? null : existing.conditions ?? null;
      const nextConfig = input.body.config !== undefined ? input.body.config ?? null : existing.config ?? null;
      assertSupportedGenericPolicyShape(nextPolicyType, nextConditions, nextConfig);
      await assertAgentAllowPolicyDoesNotPrecedeRestrictivePolicies(tx, {
        companyId: input.companyId,
        policyType: nextPolicyType,
        enabled: input.body.enabled ?? existing.enabled,
        priority: input.body.priority ?? existing.priority,
        selectors: input.body.selectors !== undefined ? (input.body.selectors ?? {}) : existing.selectors,
        excludePolicyId: existing.id,
        managementContext: input.managementContext,
      });
      const now = new Date();
      const agentEdited = input.managementContext?.actor.type === "agent";
      const [policy] = await tx
        .update(toolPolicies)
        .set({
          ...(input.body.name !== undefined ? { name: input.body.name } : {}),
          ...(input.body.description !== undefined ? { description: input.body.description ?? null } : {}),
          ...(input.body.policyType !== undefined ? { policyType: input.body.policyType } : {}),
          ...(input.body.priority !== undefined ? { priority: input.body.priority } : {}),
          ...(input.body.enabled !== undefined ? { enabled: input.body.enabled } : {}),
          ...(input.body.selectors !== undefined ? { selectors: input.body.selectors ?? {} } : {}),
          ...(input.body.conditions !== undefined ? { conditions: input.body.conditions ?? null } : {}),
          ...(input.body.config !== undefined ? { config: input.body.config ?? null } : {}),
          ...(agentEdited
            ? {
                createdByUserId: null,
                createdByAgentId: input.managementContext?.actor.agentId ?? existing.createdByAgentId,
              }
            : {}),
          updatedAt: now,
        })
        .where(eq(toolPolicies.id, existing.id))
        .returning();
      return policy;
    });
  }

  async function deletePolicy(input: { companyId: string; policyId: string; managementContext?: ConnectionManagementContext }) {
    await input.managementContext?.reauthorize();
    return db.transaction(async (tx) => {
      await lockCompanyToolPolicies(tx, input.companyId);
      const existing = await getGenericPolicyRow(tx as unknown as Db, input.companyId, input.policyId);
      assertAgentCannotMutateRestrictivePolicy(existing.policyType, input.managementContext);
      const [deleted] = await tx
        .delete(toolPolicies)
        .where(eq(toolPolicies.id, existing.id))
        .returning();
      return deleted;
    });
  }

  async function loadCatalogEntry(
    companyId: string,
    catalogEntryId: string,
    cache?: ToolAccessDecisionCache,
    cacheState?: DecisionCacheState,
  ) {
    const readEntry = async () => {
      const [entry] = await db.select(catalogEntryContextColumns).from(toolCatalogEntries).where(eq(toolCatalogEntries.id, catalogEntryId));
      return entry && entry.companyId === companyId ? entry : null;
    };
    if (!cache || !CANONICAL_UUID_RE.test(catalogEntryId)) return readEntry();
    const activeToolsKey = `active-catalog-tools:${companyId}`;
    const cachedEntries = cacheState?.resolved.get(activeToolsKey) as Map<string, {
      id: string;
      companyId: string;
      connectionId: string | null;
      applicationId: string | null;
      riskLevel: ToolRiskLevel | null;
      toolName: string | null;
      status: string;
      versionHash: string | null;
      schemaHash: string | null;
    }> | undefined;
    const entriesById = cachedEntries !== undefined
      ? cachedEntries
      : await cachedRead(cache, cacheState, activeToolsKey, async () => {
          const entries = await db
            .select(catalogEntryContextColumns)
            .from(toolCatalogEntries)
            .where(and(
              eq(toolCatalogEntries.companyId, companyId),
              eq(toolCatalogEntries.entryKind, "tool"),
              eq(toolCatalogEntries.status, "active"),
              isNull(toolCatalogEntries.quarantinedAt),
            ));
          const map = new Map<string, (typeof entries)[number]>();
          for (let i = 0; i < entries.length; i += 1) {
            const item = entries[i]!;
            map.set(item.id, item);
          }
          return map;
        });
    const entry = entriesById.get(catalogEntryId);
    if (!entry) return readEntry();
    return entry.companyId === companyId ? entry : null;
  }

  async function loadContext(
    input: ToolAccessDecisionInput,
    cache?: ToolAccessDecisionCache,
    cacheState?: DecisionCacheState,
  ): Promise<
    | { ok: true; ctx: ToolAccessContext; redaction: RedactionResult }
    | { ok: false; decision: ToolAccessDecision; redaction: RedactionResult }
  > {
    const redaction = summarizeAndRedact(input.request.arguments ?? {});
    let agentId = input.actor.agentId ?? (input.actor.actorType === "agent" ? input.actor.actorId : null);
    let heartbeatRunId = input.runContext?.heartbeatRunId ?? null;
    let issueId = input.runContext?.issueId ?? null;
    let projectId = input.runContext?.projectId ?? null;
    let routineId = input.runContext?.routineId ?? null;
    const gatewayId = input.runContext?.gatewayId ?? null;

    let agentPermissions: unknown = null;
    let runExecutionPolicy: unknown = null;
    let issueExecutionPolicy: unknown = null;
    let projectExecutionWorkspacePolicy: unknown = null;

    if (input.actor.actorType === "agent") {
      const lookupAgentId = agentId ?? "";
      let agentRows: Array<{ id: string; permissions: unknown }>;
      if (cacheState && cacheState.lastAgentCompanyId === input.companyId && cacheState.lastAgentLookupId === lookupAgentId && cacheState.lastAgentRows !== undefined) {
        agentRows = cacheState.lastAgentRows;
      } else {
        const agentKey = `agent:${input.companyId}:${lookupAgentId}`;
        const cachedAgent = cacheState?.resolved.get(agentKey) as Array<{ id: string; permissions: unknown }> | undefined;
        agentRows = cachedAgent !== undefined
          ? cachedAgent
          : await cachedRead(cache, cacheState, agentKey, async () =>
              db.select({ id: agents.id, permissions: agents.permissions }).from(agents).where(and(eq(agents.id, lookupAgentId), eq(agents.companyId, input.companyId))));
        if (cacheState) {
          cacheState.lastAgentCompanyId = input.companyId;
          cacheState.lastAgentLookupId = lookupAgentId;
          cacheState.lastAgentRows = agentRows;
        }
      }
      const [agent] = agentRows;
      if (!agent) {
        return { ok: false, redaction, decision: decision("deny", "deny_missing_agent", "Authenticated agent was not found in the company.", [], [], { redactionPlan: redaction.redactionPlan }) };
      }
      agentId = agent.id;
      agentPermissions = agent.permissions;
    }

    const originatingAgentId = input.runContext?.originatingAgentId;
    if (originatingAgentId && (input.actor.actorType !== "agent" || input.actor.actorId !== originatingAgentId)) {
      return { ok: false, redaction, decision: decision("deny", "deny_run_context_mismatch", "Run origin does not match the authenticated actor.", [], [], { redactionPlan: redaction.redactionPlan }) };
    }
    let responsibleUserId: string | null = null;
    if (heartbeatRunId) {
      const runId = heartbeatRunId;
      let runRows: Array<{
        companyId: string;
        agentId: string;
        responsibleUserId?: string | null;
        issueId: string | null;
        projectId: string | null;
        routineId: string | null;
        executionPolicy: unknown;
      }>;
      if (cacheState && cacheState.lastRunId === runId && cacheState.lastRunRows !== undefined) {
        runRows = cacheState.lastRunRows;
      } else {
        const runKey = `run:${runId}`;
        const cachedRun = cacheState?.resolved.get(runKey) as typeof runRows | undefined;
        runRows = cachedRun !== undefined
          ? cachedRun
          : await cachedRead(cache, cacheState, runKey, async () =>
              db
                .select({
                  companyId: heartbeatRuns.companyId,
                  agentId: heartbeatRuns.agentId,
                  responsibleUserId: heartbeatRuns.responsibleUserId,
                  issueId: boundRunIssueIdSql(),
                  projectId: runContextSnapshotString("projectId"),
                  routineId: runContextSnapshotString("routineId"),
                  executionPolicy: sql<unknown>`${heartbeatRuns.contextSnapshot} -> 'executionPolicy'`,
                })
                .from(heartbeatRuns)
                .where(eq(heartbeatRuns.id, runId)));
        if (cacheState) {
          cacheState.lastRunId = runId;
          cacheState.lastRunRows = runRows;
        }
      }
      const [run] = runRows;
      if (!run || run.companyId !== input.companyId || (input.actor.actorType === "agent" && run.agentId !== (originatingAgentId ?? agentId))) {
        return { ok: false, redaction, decision: decision("deny", "deny_run_context_mismatch", "Supplied run context does not match the authenticated actor.", [], [], { redactionPlan: redaction.redactionPlan }) };
      }
      agentId = originatingAgentId ? agentId : run.agentId;
      responsibleUserId = nonBlankString(run.responsibleUserId);
      runExecutionPolicy = run.executionPolicy;
      const runIssueId = nonBlankString(run.issueId);
      const runProjectId = nonBlankString(run.projectId);
      const runRoutineId = nonBlankString(run.routineId);
      if ((issueId && runIssueId && issueId !== runIssueId)
        || (projectId && runProjectId && projectId !== runProjectId)
        || (routineId && runRoutineId && routineId !== runRoutineId)) {
        return { ok: false, redaction, decision: decision("deny", "deny_run_context_mismatch", "Supplied run context does not match the stored heartbeat context.", [], [], { redactionPlan: redaction.redactionPlan }) };
      }
      issueId = runIssueId ?? issueId;
      projectId = runProjectId ?? projectId;
      routineId = runRoutineId ?? routineId;
    }

    if (issueId) {
      const contextIssueId = issueId;
      let issueRows: Array<{ companyId: string; projectId: string | null; executionPolicy: unknown }>;
      if (cacheState && cacheState.lastIssueId === contextIssueId && cacheState.lastIssueRows !== undefined) {
        issueRows = cacheState.lastIssueRows;
      } else {
        const issueKey = `issue:${contextIssueId}`;
        const cachedIssue = cacheState?.resolved.get(issueKey) as typeof issueRows | undefined;
        issueRows = cachedIssue !== undefined
          ? cachedIssue
          : await cachedRead(cache, cacheState, issueKey, async () =>
              db.select({ companyId: issues.companyId, projectId: issues.projectId, executionPolicy: issues.executionPolicy }).from(issues).where(eq(issues.id, contextIssueId)));
        if (cacheState) {
          cacheState.lastIssueId = contextIssueId;
          cacheState.lastIssueRows = issueRows;
        }
      }
      const [issue] = issueRows;
      if (!issue || issue.companyId !== input.companyId) {
        return { ok: false, redaction, decision: decision("deny", "deny_company_boundary", "Issue context is outside the company.", [], [], { redactionPlan: redaction.redactionPlan }) };
      }
      if (projectId && projectId !== issue.projectId) {
        return { ok: false, redaction, decision: decision("deny", "deny_run_context_mismatch", "Project context does not match the issue context.", [], [], { redactionPlan: redaction.redactionPlan }) };
      }
      projectId = projectId ?? issue.projectId;
      issueExecutionPolicy = issue.executionPolicy;
    }
    if (projectId) {
      const contextProjectId = projectId;
      let projectRows: Array<{ companyId: string; executionWorkspacePolicy: unknown }>;
      if (cacheState && cacheState.lastProjectId === contextProjectId && cacheState.lastProjectRows !== undefined) {
        projectRows = cacheState.lastProjectRows;
      } else {
        const projectKey = `project:${contextProjectId}`;
        const cachedProject = cacheState?.resolved.get(projectKey) as typeof projectRows | undefined;
        projectRows = cachedProject !== undefined
          ? cachedProject
          : await cachedRead(cache, cacheState, projectKey, async () =>
              db.select({ companyId: projects.companyId, executionWorkspacePolicy: projects.executionWorkspacePolicy }).from(projects).where(eq(projects.id, contextProjectId)));
        if (cacheState) {
          cacheState.lastProjectId = contextProjectId;
          cacheState.lastProjectRows = projectRows;
        }
      }
      const [project] = projectRows;
      if (!project || project.companyId !== input.companyId) {
        return { ok: false, redaction, decision: decision("deny", "deny_company_boundary", "Project context is outside the company.", [], [], { redactionPlan: redaction.redactionPlan }) };
      }
      projectExecutionWorkspacePolicy = project.executionWorkspacePolicy;
    }
    if (routineId) {
      const contextRoutineId = routineId;
      let routineRows: Array<{ companyId: string }>;
      if (cacheState && cacheState.lastRoutineId === contextRoutineId && cacheState.lastRoutineRows !== undefined) {
        routineRows = cacheState.lastRoutineRows;
      } else {
        const routineKey = `routine:${contextRoutineId}`;
        const cachedRoutine = cacheState?.resolved.get(routineKey) as typeof routineRows | undefined;
        routineRows = cachedRoutine !== undefined
          ? cachedRoutine
          : await cachedRead(cache, cacheState, routineKey, async () =>
              db.select({ companyId: routines.companyId }).from(routines).where(eq(routines.id, contextRoutineId)));
        if (cacheState) {
          cacheState.lastRoutineId = contextRoutineId;
          cacheState.lastRoutineRows = routineRows;
        }
      }
      const [routine] = routineRows;
      if (!routine || routine.companyId !== input.companyId) {
        return { ok: false, redaction, decision: decision("deny", "deny_company_boundary", "Routine context is outside the company.", [], [], { redactionPlan: redaction.redactionPlan }) };
      }
    }

    let applicationId = input.request.applicationId ?? null;
    let connectionId = input.request.connectionId ?? null;
    let catalogEntryId = input.request.catalogEntryId ?? null;
    let catalogStatus: string | null = null;
    let catalogVersionHash: string | null = null;
    let catalogSchemaHash: string | null = null;
    let catalogToolName: string | null = null;
    let providerType = typeof input.request.providerType === "string" ? input.request.providerType : null;
    let applicationKey = typeof input.request.applicationKey === "string" ? input.request.applicationKey : null;
    let upstreamToolName = typeof input.request.upstreamToolName === "string" ? input.request.upstreamToolName : null;
    let riskLevel = asToolRiskLevel(input.request.riskLevel);
    let connectionTransport: string | null = null;
    let agentAccessConfigured = false;
    let applicationType: string | null = null;

    if (catalogEntryId) {
      let entry: {
        id: string;
        companyId: string;
        connectionId: string | null;
        applicationId: string | null;
        riskLevel: ToolRiskLevel | null;
        toolName: string | null;
        status: string;
        versionHash: string | null;
        schemaHash: string | null;
      } | null | undefined;
      if (cacheState && CANONICAL_UUID_RE.test(catalogEntryId)) {
        let cachedEntries = cacheState.lastCompanyId === input.companyId ? cacheState.lastActiveCatalogTools : undefined;
        if (cachedEntries === undefined) {
          cachedEntries = cacheState.resolved.get(`active-catalog-tools:${input.companyId}`) as typeof cachedEntries;
          if (cachedEntries !== undefined) {
            if (cacheState.lastCompanyId !== input.companyId) {
              cacheState.lastCompanyId = input.companyId;
              cacheState.lastEnabledPolicies = undefined;
            }
            cacheState.lastActiveCatalogTools = cachedEntries;
          }
        }
        if (cachedEntries !== undefined) {
          const hit = cachedEntries.get(catalogEntryId);
          if (hit) {
            entry = hit.companyId === input.companyId ? hit : null;
          }
        }
      }
      if (entry === undefined) {
        entry = await loadCatalogEntry(input.companyId, catalogEntryId, cache, cacheState);
      }
      if (!entry) {
        return { ok: false, redaction, decision: decision("deny", "deny_missing_tool", "Requested tool is not in the company catalog.", [], [], { redactionPlan: redaction.redactionPlan }) };
      }
      connectionId = entry.connectionId;
      applicationId = entry.applicationId ?? applicationId;
      riskLevel = entry.riskLevel;
      upstreamToolName = upstreamToolName ?? entry.toolName;
      catalogStatus = entry.status;
      catalogToolName = entry.toolName;
      catalogVersionHash = entry.versionHash;
      catalogSchemaHash = entry.schemaHash;
    } else if (connectionId) {
      const entryConnectionId = connectionId;
      const entryNameKey = `catalog-entry-name:${input.companyId}:${entryConnectionId}:${input.request.toolName}`;
      const cachedEntryName = cacheState?.resolved.get(entryNameKey) as Array<{
        id: string;
        companyId: string;
        connectionId: string | null;
        applicationId: string | null;
        riskLevel: ToolRiskLevel | null;
        toolName: string | null;
        status: string;
        versionHash: string | null;
        schemaHash: string | null;
      }> | undefined;
      const [entry] = cachedEntryName !== undefined
        ? cachedEntryName
        : await cachedRead(cache, cacheState, entryNameKey, async () =>
            db
              .select(catalogEntryContextColumns)
              .from(toolCatalogEntries)
              .where(and(eq(toolCatalogEntries.companyId, input.companyId), eq(toolCatalogEntries.connectionId, entryConnectionId), eq(toolCatalogEntries.name, input.request.toolName))));
      if (entry) {
        catalogEntryId = entry.id;
        applicationId = entry.applicationId ?? applicationId;
        riskLevel = entry.riskLevel;
        upstreamToolName = upstreamToolName ?? entry.toolName;
        catalogStatus = entry.status;
        catalogToolName = entry.toolName;
        catalogVersionHash = entry.versionHash;
        catalogSchemaHash = entry.schemaHash;
      }
    }

    if (connectionId) {
      const contextConnectionId = connectionId;
      let connectionRows: Array<{
        companyId: string;
        applicationId: string | null;
        enabled: boolean;
        status: string;
        transport: string;
        agentAccessConfigured: boolean;
      }>;
      if (cacheState && cacheState.lastConnectionId === contextConnectionId && cacheState.lastConnectionRows !== undefined) {
        connectionRows = cacheState.lastConnectionRows;
      } else {
        const connectionKey = `connection:${contextConnectionId}`;
        const cachedConnection = cacheState?.resolved.get(connectionKey) as typeof connectionRows | undefined;
        connectionRows = cachedConnection !== undefined
          ? cachedConnection
          : await cachedRead(cache, cacheState, connectionKey, async () => {
              const row = await readCachedToolConnectionPolicyById(db, contextConnectionId);
              return row
                ? [{
                    companyId: row.companyId,
                    applicationId: row.applicationId,
                    enabled: row.enabled,
                    status: row.status,
                    transport: row.transport,
                    agentAccessConfigured: row.agentAccessConfigured,
                  }]
                : [];
            });
        if (cacheState) {
          cacheState.lastConnectionId = contextConnectionId;
          cacheState.lastConnectionRows = connectionRows;
        }
      }
      const [connection] = connectionRows;
      if (!connection || connection.companyId !== input.companyId) {
        return { ok: false, redaction, decision: decision("deny", "deny_company_boundary", "Connection is outside the company.", [], [], { redactionPlan: redaction.redactionPlan }) };
      }
      if (!connection.enabled || connection.status === "disabled" || connection.status === "archived") {
        return { ok: false, redaction, decision: decision("deny", "deny_disabled_connection", "Connection is disabled.", [], [], { redactionPlan: redaction.redactionPlan }) };
      }
      applicationId = connection.applicationId;
      connectionTransport = connection.transport;
      agentAccessConfigured = Boolean(connection.agentAccessConfigured);
    }
    if (applicationId) {
      const contextApplicationId = applicationId;
      let applicationRows: Array<{
        companyId: string;
        applicationKey: string | null;
        status: string;
        type: string;
      }>;
      if (cacheState && cacheState.lastApplicationId === contextApplicationId && cacheState.lastApplicationRows !== undefined) {
        applicationRows = cacheState.lastApplicationRows;
      } else {
        const applicationKeyCache = `application:${contextApplicationId}`;
        const cachedApplication = cacheState?.resolved.get(applicationKeyCache) as typeof applicationRows | undefined;
        applicationRows = cachedApplication !== undefined
          ? cachedApplication
          : await cachedRead(cache, cacheState, applicationKeyCache, async () => {
              const row = await readCachedToolApplicationById(db, contextApplicationId);
              return row
                ? [{
                    companyId: row.companyId,
                    applicationKey: row.applicationKey,
                    status: row.status,
                    type: row.type,
                  }]
                : [];
            });
        if (cacheState) {
          cacheState.lastApplicationId = contextApplicationId;
          cacheState.lastApplicationRows = applicationRows;
        }
      }
      const [application] = applicationRows;
      if (!application || application.companyId !== input.companyId) {
        return { ok: false, redaction, decision: decision("deny", "deny_company_boundary", "Application is outside the company.", [], [], { redactionPlan: redaction.redactionPlan }) };
      }
      if (application.status === "disabled") {
        return { ok: false, redaction, decision: decision("deny", "deny_disabled_application", "Application is disabled.", [], [], { redactionPlan: redaction.redactionPlan }) };
      }
      if (application.status === "archived") {
        return { ok: false, redaction, decision: decision("deny", "deny_archived_application", "Application is archived.", [], [], { redactionPlan: redaction.redactionPlan }) };
      }
      applicationKey = applicationKey ?? application.applicationKey;
      applicationType = application.type;
    }
    providerType = providerType
      ?? (applicationType === "mcp_http" && connectionTransport === "mcp_remote"
        ? "mcp_remote_http"
        : applicationType === "mcp_stdio" && connectionTransport === "local_stdio"
        ? "mcp_local_stdio"
        : null);

    const hostedGitHubAdvisory = (catalogToolName === GITHUB_REPOSITORY_ADVISORY_ACTION || catalogToolName === GITHUB_ORGANIZATION_ADVISORY_ACTION)
      && connectionTransport === "mcp_remote" && connectionId !== null
      && await cachedRead(cache, cacheState, `github-advisory-scope:${connectionId}`, async () => {
        const [connection] = await db.select({
          transport: toolConnections.transport,
          config: toolConnections.config,
          transportConfig: toolConnections.transportConfig,
        }).from(toolConnections).where(and(
          eq(toolConnections.companyId, input.companyId),
          eq(toolConnections.id, connectionId!),
        )).limit(1);
        return Boolean(connection && isHostedGitHubToolsetConnection(connection));
      });
    if (hostedGitHubAdvisory && catalogToolName === GITHUB_ORGANIZATION_ADVISORY_ACTION) {
      return { ok: false, redaction, decision: decision("deny", "deny_policy_block",
        "Organization-wide repository security advisories are unavailable on this GitHub connection.", [], [], { redactionPlan: redaction.redactionPlan }) };
    }
    const githubAdvisoryAccessRequired = hostedGitHubAdvisory && catalogToolName === GITHUB_REPOSITORY_ADVISORY_ACTION;

    const trustResolution = input.actor.actorType === "agent"
      ? resolveCoreTrustPreset({
          companyId: input.companyId,
          agent: { companyId: input.companyId, permissions: agentPermissions },
          project: projectId ? { companyId: input.companyId, executionWorkspacePolicy: projectExecutionWorkspacePolicy } : null,
          issue: issueId ? { companyId: input.companyId, executionPolicy: issueExecutionPolicy } : null,
          run: heartbeatRunId ? { companyId: input.companyId, executionPolicy: runExecutionPolicy } : null,
        })
      : { kind: "standard" as const };
    const lowTrust = trustResolution.kind === "low_trust_review" || trustResolution.kind === "denied";

    return {
      ok: true,
      redaction,
      ctx: {
        companyId: input.companyId,
        actorType: input.actor.actorType,
        actorId: input.actor.actorId,
        agentId,
        responsibleUserId,
        heartbeatRunId,
        issueId,
        projectId,
        routineId,
        gatewayId,
        applicationId,
        connectionId,
        catalogEntryId,
        catalogStatus,
        catalogVersionHash,
        catalogSchemaHash,
        ...(githubAdvisoryAccessRequired && { githubAdvisoryAccessRequired }),
        providerType,
        connectionTransport,
        agentAccessConfigured,
        lowTrust,
        applicationKey,
        upstreamToolName,
        toolName: input.request.toolName,
        riskLevel,
        argumentsHash: input.request.sideEffecting
          ? toolRequestIdentityHash(input.request.arguments, options.toolActionSigningSecret)
          : redaction.summary.sha256 ?? sha256(input.request.arguments ?? {}),
        arguments: input.request.arguments ?? {},
      },
    };
  }

  function sortedIdKey(ids: ReadonlyArray<string>): string {
    if (ids.length === 0) return "";
    if (ids.length === 1) return ids[0]!;
    return ids.slice().sort().join(",");
  }

  type BindingWithProfile = {
    binding: typeof toolProfileBindings.$inferSelect;
    profile: typeof toolProfiles.$inferSelect;
  };

  function profileBindingsScopeKey(ctx: {
    companyId: string;
    agentId: string | null;
    projectId: string | null;
    routineId: string | null;
    issueId: string | null;
    gatewayId: string | null;
  }): string {
    return `profile-bindings-with-profiles:${ctx.companyId}\0${ctx.agentId ?? "\x01"}\0${ctx.projectId ?? "\x01"}\0${ctx.routineId ?? "\x01"}\0${ctx.issueId ?? "\x01"}\0${ctx.gatewayId ?? "\x01"}`;
  }

  function loadProfileBindingsWithProfiles(
    ctx: {
      companyId: string;
      agentId: string | null;
      projectId: string | null;
      routineId: string | null;
      issueId: string | null;
      gatewayId: string | null;
    },
    cache?: ToolAccessDecisionCache,
    cacheState?: DecisionCacheState,
  ): Promise<BindingWithProfile[]> {
    const bindingsKey = profileBindingsScopeKey(ctx);
    const cachedBindings = cacheState?.resolved.get(bindingsKey) as BindingWithProfile[] | undefined;
    if (cachedBindings !== undefined) return Promise.resolve(cachedBindings);
    const targetConditions = [
      and(eq(toolProfileBindings.targetType, "company"), eq(toolProfileBindings.targetId, ctx.companyId)),
      ...(ctx.agentId
        ? [
            and(eq(toolProfileBindings.targetType, "agent"), eq(toolProfileBindings.targetId, ctx.agentId)),
            and(
              eq(toolProfileBindings.targetType, "team"),
              sql`exists (
                select 1 from ${teamMembers}
                inner join ${teams}
                  on ${teams.id} = ${teamMembers.teamId}
                  and ${teams.companyId} = ${ctx.companyId}
                  and ${teams.archivedAt} is null
                where ${teamMembers.companyId} = ${ctx.companyId}
                  and ${teamMembers.subjectType} = 'agent'
                  and ${teamMembers.subjectId} = ${ctx.agentId}
                  and ${teamMembers.teamId} = ${safeTeamUuidSql(sql`${toolProfileBindings.targetId}`)}
              )`,
            ),
          ]
        : []),
      ...(ctx.projectId ? [and(eq(toolProfileBindings.targetType, "project"), eq(toolProfileBindings.targetId, ctx.projectId))] : []),
      ...(ctx.routineId ? [and(eq(toolProfileBindings.targetType, "routine"), eq(toolProfileBindings.targetId, ctx.routineId))] : []),
      ...(ctx.issueId ? [and(eq(toolProfileBindings.targetType, "issue"), eq(toolProfileBindings.targetId, ctx.issueId))] : []),
      ...(ctx.gatewayId ? [and(eq(toolProfileBindings.targetType, "gateway"), eq(toolProfileBindings.targetId, ctx.gatewayId))] : []),
    ];
    return cachedRead(cache, cacheState, bindingsKey, async () =>
      db
        .select({ binding: toolProfileBindings, profile: toolProfiles })
        .from(toolProfileBindings)
        .innerJoin(
          toolProfiles,
          and(
            eq(toolProfiles.id, toolProfileBindings.profileId),
            eq(toolProfiles.companyId, toolProfileBindings.companyId),
          ),
        )
        .where(and(
          eq(toolProfileBindings.companyId, ctx.companyId),
          or(...targetConditions),
        )));
  }

  function loadEnabledPoliciesForCompany(
    companyId: string,
    cache?: ToolAccessDecisionCache,
    cacheState?: DecisionCacheState,
  ): Promise<PolicySelectorIndex<EnabledToolPolicy>> {
    const enabledPoliciesKey = `enabled-policies:${companyId}`;
    const cachedPolicies = cacheState?.resolved.get(enabledPoliciesKey) as PolicySelectorIndex<EnabledToolPolicy> | undefined;
    if (cachedPolicies !== undefined) return Promise.resolve(cachedPolicies);
    return cachedRead(cache, cacheState, enabledPoliciesKey, async () => indexEnabledToolPolicies(
      await db.select().from(toolPolicies).where(and(eq(toolPolicies.companyId, companyId), eq(toolPolicies.enabled, true))).orderBy(asc(toolPolicies.priority), asc(toolPolicies.createdAt))));
  }

  async function computeEffectiveProfiles(
    ctx: ToolAccessContext,
    cache?: ToolAccessDecisionCache,
    cacheState?: DecisionCacheState,
  ): Promise<EffectiveProfileState> {
    const gatewayId = ctx.gatewayId;
    const gatewayKey = gatewayId ? `gateway-profile-mode:${ctx.companyId}:${gatewayId}` : null;
    const cachedGateway = gatewayKey
      ? cacheState?.resolved.get(gatewayKey) as Array<{ defaultProfileMode: string | null }> | undefined
      : undefined;
    const [bindingRows, gatewayRows] = await Promise.all([
      loadProfileBindingsWithProfiles(ctx, cache, cacheState),
      !gatewayId
        ? Promise.resolve<Array<{ defaultProfileMode: string | null }>>([])
        : cachedGateway !== undefined
          ? Promise.resolve(cachedGateway)
          : cachedRead(cache, cacheState, gatewayKey!, async () =>
              db
                .select({ defaultProfileMode: toolMcpGateways.defaultProfileMode })
                .from(toolMcpGateways)
                .where(and(
                  eq(toolMcpGateways.companyId, ctx.companyId),
                  eq(toolMcpGateways.id, gatewayId),
                ))
                .limit(1)),
    ]);
    const hasTeamBinding = bindingRows.some((row) => row.binding.targetType === "team");
    let agentTeamIds: string[] = [];
    if (hasTeamBinding && ctx.agentId) {
      const [rawAgentTeamIds, responsibleUserTeamIds] = await Promise.all([
        cachedRead(
          cache,
          cacheState,
          `agent-team-ids:${ctx.companyId}:${ctx.agentId}`,
          () => getActorTeamIds(db, ctx.companyId, "agent", ctx.agentId!),
        ),
        ctx.responsibleUserId
          ? cachedRead(
              cache,
              cacheState,
              `user-team-ids:${ctx.companyId}:${ctx.responsibleUserId}`,
              () => getActorTeamIds(db, ctx.companyId, "user", ctx.responsibleUserId!),
            )
          : Promise.resolve<string[] | null>(null),
      ]);
      if (responsibleUserTeamIds) {
        const userTeamSet = new Set(responsibleUserTeamIds);
        agentTeamIds = rawAgentTeamIds.filter((id) => userTeamSet.has(id));
      } else {
        agentTeamIds = rawAgentTeamIds;
      }
    }
    const agentTeamIdSet = new Set(agentTeamIds);
    const matchingBindings: Array<typeof toolProfileBindings.$inferSelect> = [];
    const profilesById = new Map<string, typeof toolProfiles.$inferSelect>();
    for (let i = 0; i < bindingRows.length; i += 1) {
      const row = bindingRows[i]!;
      if (!isProfileBindingAllowedForTrust(row.binding.targetType, Boolean(ctx.lowTrust))) {
        continue;
      }
      if (targetMatches(row.binding, ctx, agentTeamIdSet)) {
        matchingBindings.push(row.binding);
        if (!profilesById.has(row.profile.id)) {
          profilesById.set(row.profile.id, row.profile);
        }
      }
    }
    if (matchingBindings.length === 0) {
      return {
        profiles: [],
        effectiveProfileIds: [],
        entries: [],
        entriesByProfile: EMPTY_PROFILE_ENTRIES_BY_PROFILE,
        entryConnectionIds: EMPTY_STRING_SET,
        hasConnectionAccessProfile: false,
        hasTimeWindowConditions: false,
      };
    }
    const candidateProfiles = Array.from(profilesById.values());
    const gateway = gatewayRows[0];
    const activeBindings = effectiveToolProfileBindings(
      matchingBindings,
      candidateProfiles,
      ctx.connectionId,
      { includeAdditiveAppProfiles: gateway?.defaultProfileMode !== "gateway_only" },
    );
    const profileIds = profileIdsInBindingOrder(activeBindings);
    const activeProfiles: Array<typeof toolProfiles.$inferSelect> = [];
    const activeProfileIds: string[] = [];
    let hasConnectionAccessProfile = false;
    for (let i = 0; i < profileIds.length; i += 1) {
      const profile = profilesById.get(profileIds[i]!);
      if (profile && profile.status === "active") {
        activeProfiles.push(profile);
        activeProfileIds.push(profile.id);
        if (!hasConnectionAccessProfile && ctx.connectionId && isConnectionAccessProfile(profile, ctx.connectionId)) {
          hasConnectionAccessProfile = true;
        }
      }
    }
    let entryState: {
      entries: Array<typeof toolProfileEntries.$inferSelect>;
      entriesByProfile: ReadonlyMap<string, ReadonlyArray<typeof toolProfileEntries.$inferSelect>>;
      entryConnectionIds: ReadonlySet<string>;
      hasTimeWindowConditions: boolean;
    };
    if (activeProfileIds.length > 0) {
      const entriesKey = `profile-entries:${ctx.companyId}:${sortedIdKey(activeProfileIds)}`;
      const cachedEntryState = cacheState?.resolved.get(entriesKey) as typeof entryState | undefined;
      if (cachedEntryState !== undefined) {
        entryState = cachedEntryState;
      } else if (cache && cacheState) {
        const includeAdditiveAppProfiles = gateway?.defaultProfileMode !== "gateway_only";
        const batchBindings = includeAdditiveAppProfiles
          ? effectiveToolProfileBindings(
              matchingBindings,
              candidateProfiles,
              null,
              { includeAdditiveAppProfiles: true },
            )
          : activeBindings;
        const batchActiveProfileIds: string[] = [];
        for (const id of profileIdsInBindingOrder(batchBindings)) {
          const profile = profilesById.get(id);
          if (profile && profile.status === "active") batchActiveProfileIds.push(profile.id);
        }
        const allEntriesKey = `all-profile-entries:${ctx.companyId}:${sortedIdKey(batchActiveProfileIds)}`;
        const cachedAllByProfile = cacheState.resolved.get(allEntriesKey) as ReadonlyMap<string, ReadonlyArray<typeof toolProfileEntries.$inferSelect>> | undefined;
        const allByProfile = cachedAllByProfile !== undefined
          ? cachedAllByProfile
          : await cachedRead(cache, cacheState, allEntriesKey, async () => {
              const rows = await readCachedToolProfileEntriesByProfileIds(
                db,
                ctx.companyId,
                batchActiveProfileIds,
              );
              return indexProfileEntriesByProfile(rows);
            });
        entryState = await cachedRead(cache, cacheState, entriesKey, async () => {
          const entries: Array<typeof toolProfileEntries.$inferSelect> = [];
          const slicedEntriesByProfile = new Map<string, ReadonlyArray<typeof toolProfileEntries.$inferSelect>>();
          let entryConnectionIds: Set<string> | null = null;
          let hasTimeWindowConditions = false;
          for (let i = 0; i < activeProfileIds.length; i += 1) {
            const profileId = activeProfileIds[i]!;
            const profileEntries = allByProfile.get(profileId);
            if (!profileEntries || profileEntries.length === 0) continue;
            slicedEntriesByProfile.set(profileId, profileEntries);
            for (let j = 0; j < profileEntries.length; j += 1) {
              const entry = profileEntries[j]!;
              entries.push(entry);
              if (entry.connectionId) {
                if (!entryConnectionIds) entryConnectionIds = new Set();
                entryConnectionIds.add(entry.connectionId);
              }
              if (!hasTimeWindowConditions && entryHasTimeWindowCondition(entry)) {
                hasTimeWindowConditions = true;
              }
            }
          }
          const entriesByProfile: ReadonlyMap<string, ReadonlyArray<typeof toolProfileEntries.$inferSelect>> =
            slicedEntriesByProfile.size === 0 ? EMPTY_PROFILE_ENTRIES_BY_PROFILE : slicedEntriesByProfile;
          if (slicedEntriesByProfile.size > 0) {
            compiledProfileEntryIndices.set(
              slicedEntriesByProfile,
              compiledProfileEntryIndices.get(allByProfile) ?? new Map(),
            );
          }
          return {
            entries,
            entriesByProfile,
            entryConnectionIds: entryConnectionIds ?? EMPTY_STRING_SET,
            hasTimeWindowConditions,
          };
        });
      } else {
        const entries = await readCachedToolProfileEntriesByProfileIds(
          db,
          ctx.companyId,
          activeProfileIds,
        );
        let entryConnectionIds: Set<string> | null = null;
        let hasTimeWindowConditions = false;
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i]!;
          if (entry.connectionId) {
            if (!entryConnectionIds) entryConnectionIds = new Set();
            entryConnectionIds.add(entry.connectionId);
          }
          if (!hasTimeWindowConditions && entryHasTimeWindowCondition(entry)) {
            hasTimeWindowConditions = true;
          }
        }
        entryState = {
          entries,
          entriesByProfile: indexProfileEntriesByProfile(entries),
          entryConnectionIds: entryConnectionIds ?? EMPTY_STRING_SET,
          hasTimeWindowConditions,
        };
      }
    } else {
      entryState = {
        entries: [],
        entriesByProfile: EMPTY_PROFILE_ENTRIES_BY_PROFILE,
        entryConnectionIds: EMPTY_STRING_SET,
        hasTimeWindowConditions: false,
      };
    }
    return {
      profiles: activeProfiles,
      effectiveProfileIds: activeProfileIds,
      entries: entryState.entries,
      entriesByProfile: entryState.entriesByProfile,
      entryConnectionIds: entryState.entryConnectionIds,
      hasConnectionAccessProfile,
      hasTimeWindowConditions: entryState.hasTimeWindowConditions,
    };
  }

  async function effectiveProfiles(
    ctx: ToolAccessContext,
    cache?: ToolAccessDecisionCache,
    cacheState?: DecisionCacheState,
    effectiveProfileKey?: string,
  ): Promise<EffectiveProfileState> {
    if (!cache || !cacheState || !effectiveProfileKey) {
      return computeEffectiveProfiles(ctx, cache, cacheState);
    }
    const resolved = cacheState.effectiveProfilesResolved.get(effectiveProfileKey);
    if (resolved !== undefined) return resolved;
    const inflight = cacheState.effectiveProfilesPending.get(effectiveProfileKey);
    if (inflight) return inflight;
    const pending = computeEffectiveProfiles(ctx, cache, cacheState).then(
      (value) => {
        if (cacheState.effectiveProfilesPending.get(effectiveProfileKey) === pending) {
          cacheState.effectiveProfilesPending.delete(effectiveProfileKey);
          cacheState.effectiveProfilesResolved.set(effectiveProfileKey, value);
        }
        return value;
      },
      (error) => {
        if (cacheState.effectiveProfilesPending.get(effectiveProfileKey) === pending) {
          cacheState.effectiveProfilesPending.delete(effectiveProfileKey);
        }
        throw error;
      },
    );
    cacheState.effectiveProfilesPending.set(effectiveProfileKey, pending);
    return pending;
  }

  async function connectionAccessBoundary(
    ctx: ToolAccessContext,
    cache?: ToolAccessDecisionCache,
    cacheState?: DecisionCacheState,
  ): Promise<ConnectionAccessBoundary | null> {
    if (ctx.actorType !== "agent" || !ctx.connectionId) return null;
    const connectionId = ctx.connectionId;
    const boundaryKey = `connection-access-boundary:${ctx.companyId}:${ctx.agentId ?? "none"}:${connectionId}`;
    const cachedBoundary = cacheState?.resolved.get(boundaryKey) as ConnectionAccessBoundary | null | undefined;
    if (cachedBoundary !== undefined) return cachedBoundary;
    return cachedRead(cache, cacheState, boundaryKey, async () => {
      const boundaries = await readConnectionAccessBoundaries(db, {
        companyId: ctx.companyId,
        agentId: ctx.agentId,
        connectionIds: [connectionId],
        knownConnections: new Map([[connectionId, {
          transport: ctx.connectionTransport,
          agentAccessConfigured: ctx.agentAccessConfigured,
        }]]),
      });
      return boundaries.get(connectionId) ?? null;
    });
  }

  async function explicitGrant(
    ctx: ToolAccessContext,
    cache?: ToolAccessDecisionCache,
    options: { toolTargetedOnly?: boolean } = {},
    cacheState?: DecisionCacheState,
  ): Promise<boolean> {
    const principalType = ctx.actorType === "agent" ? "agent" : ctx.actorType === "user" ? "user" : null;
    const principalId = ctx.actorType === "agent" ? ctx.agentId : ctx.actorId;
    if (!principalType || !principalId) return false;
    const grantKey = `tool-grants:${ctx.companyId}:${principalType}:${principalId}`;
    const cachedGrants = cacheState?.resolved.get(grantKey) as Array<typeof principalPermissionGrants.$inferSelect> | undefined;
    const grants = cachedGrants !== undefined
      ? cachedGrants
      : await cachedRead(cache, cacheState, grantKey, async () =>
          db
            .select()
            .from(principalPermissionGrants)
            .where(and(
              eq(principalPermissionGrants.companyId, ctx.companyId),
              eq(principalPermissionGrants.principalType, principalType),
              eq(principalPermissionGrants.principalId, principalId),
              eq(principalPermissionGrants.permissionKey, "tools:use"),
            )));
    if (grants.length === 0) return false;
    const toolTargetedOnly = Boolean(options.toolTargetedOnly);
    for (let i = 0; i < grants.length; i += 1) {
      const grant = grants[i]!;
      if ((!toolTargetedOnly || isToolTargetedGrant(grant.scope)) && scopeAllowsTool(grant.scope, ctx)) {
        return true;
      }
    }
    return false;
  }

  async function enforceRateLimit(policy: typeof toolPolicies.$inferSelect, ctx: ToolAccessContext, consume: boolean) {
    const rule = rateLimitRule(policy);
    if (!rule) return null;
    const now = new Date();
    const start = windowStart(now, rule.windowSeconds);
    const kind = windowKind(rule.windowSeconds);
    const resetAt = new Date(start.getTime() + rule.windowSeconds * 1000);
    const bucketKey = `${policy.id}:${rateBucket(rule, ctx)}`;
    const counterWhere = and(
      eq(toolRateLimitCounters.companyId, ctx.companyId),
      eq(toolRateLimitCounters.policyId, policy.id),
      eq(toolRateLimitCounters.counterKey, bucketKey),
      eq(toolRateLimitCounters.windowKind, kind),
      eq(toolRateLimitCounters.windowStartAt, start),
    );
    if (!consume) {
      const [existing] = await db.select().from(toolRateLimitCounters).where(counterWhere);
      const count = existing ? Math.max(0, existing.limit - existing.remaining) : 0;
      return { limited: count >= rule.limit, count, limit: rule.limit, windowSeconds: rule.windowSeconds, bucketKey };
    }

    const [counter] = await db
      .insert(toolRateLimitCounters)
      .values({
        companyId: ctx.companyId,
        policyId: policy.id,
        counterKey: bucketKey,
        scopeType: "policy",
        scopeId: policy.id,
        windowKind: kind,
        windowStartAt: start,
        limit: rule.limit,
        remaining: Math.max(0, rule.limit - 1),
        resetAt,
      })
      .onConflictDoUpdate({
        target: [
          toolRateLimitCounters.companyId,
          toolRateLimitCounters.policyId,
          toolRateLimitCounters.counterKey,
          toolRateLimitCounters.windowKind,
          toolRateLimitCounters.windowStartAt,
        ],
        set: {
          limit: rule.limit,
          // Preserve the number already spent when an operator changes the limit.
          remaining: sql`greatest(0, ${rule.limit} - (${toolRateLimitCounters.limit} - ${toolRateLimitCounters.remaining}) - 1)`,
          resetAt,
          updatedAt: now,
        },
        setWhere: sql`${toolRateLimitCounters.limit} - ${toolRateLimitCounters.remaining} < ${rule.limit}`,
      })
      .returning({ remaining: toolRateLimitCounters.remaining });
    if (!counter) {
      return { limited: true, count: rule.limit, limit: rule.limit, windowSeconds: rule.windowSeconds, bucketKey };
    }
    return {
      limited: false,
      count: Math.max(0, rule.limit - counter.remaining),
      limit: rule.limit,
      windowSeconds: rule.windowSeconds,
      bucketKey,
    };
  }

  async function recordTrustRuleHit(policy: typeof toolPolicies.$inferSelect, ctx: ToolAccessContext, redaction: RedactionResult) {
    const now = new Date();
    const config = policyConfig(policy);
    const rule = trustRuleConfig(policy) ?? {};
    const nextRule = {
      ...rule,
      hitCount: Math.max(0, Number(rule.hitCount ?? 0)) + 1,
      lastHitAt: now.toISOString(),
    };
    await db
      .update(toolPolicies)
      .set({ config: { ...config, trustRule: nextRule }, updatedAt: now })
      .where(eq(toolPolicies.id, policy.id));
    await db.insert(toolAccessAuditEvents).values({
      companyId: ctx.companyId,
      connectionId: ctx.connectionId,
      catalogEntryId: ctx.catalogEntryId,
      actorType: ctx.actorType,
      actorId: ctx.actorId,
      action: "tool_access.trust_rule_used",
      outcome: "success",
      reasonCode: "allow_trust_rule",
      details: {
        policyId: policy.id,
        agentId: ctx.agentId,
        issueId: ctx.issueId,
        runId: ctx.heartbeatRunId,
        toolName: ctx.toolName,
        hitCount: nextRule.hitCount,
        argumentsSummary: redaction.summary,
      },
    });
    await db.insert(toolCallEvents).values({
      companyId: ctx.companyId,
      eventType: "trust_rule_used",
      actorType: ctx.actorType,
      actorId: ctx.actorId,
      agentId: ctx.agentId,
      runId: ctx.heartbeatRunId,
      issueId: ctx.issueId,
      applicationId: ctx.applicationId,
      connectionId: ctx.connectionId,
      catalogEntryId: ctx.catalogEntryId,
      toolName: ctx.toolName,
      decision: "allow",
      matchedPolicyIds: [policy.id],
      reasonCode: "allow_trust_rule",
      outcome: "success",
      argumentsSummary: redaction.summary,
      requestHash: redaction.summary.sha256 ?? null,
      requestSummary: redaction.summary,
      redactionPlan: redaction.redactionPlan,
      metadata: { hitCount: nextRule.hitCount },
    });
  }

  async function admittedRateLimitAdmissions(ctx: ToolAccessContext, invocationId: string, previewHash?: string): Promise<ConsumedRateAdmission[] | null> {
    const [invocation] = await db.select({
      actorType: toolInvocations.actorType, actorId: toolInvocations.actorId, agentId: toolInvocations.agentId,
      runId: toolInvocations.runId, issueId: toolInvocations.issueId, gatewayId: toolInvocations.gatewayId,
      applicationId: toolInvocations.applicationId, connectionId: toolInvocations.connectionId,
      catalogEntryId: toolInvocations.catalogEntryId, toolName: toolInvocations.toolName,
      providerType: toolInvocations.providerType, applicationKey: toolInvocations.applicationKey,
      upstreamToolName: toolInvocations.upstreamToolName, argumentsHash: toolInvocations.argumentsHash,
      status: toolInvocations.status, policyDecision: toolInvocations.policyDecision, approvalState: toolInvocations.approvalState,
      policyExplanation: toolInvocations.policyExplanation,
    }).from(toolInvocations).where(and(eq(toolInvocations.companyId, ctx.companyId), eq(toolInvocations.id, invocationId)));
    // A parked request already spent its slot before asking for review. Reusing
    // that admission only skips the same rate rule; current policy and the
    // gateway's approval/claim owners still decide whether it may execute.
    const delegated = invocation?.policyExplanation?.delegatedConnectionTest as { agentId?: string } | undefined;
    const gatewayIssuer = invocation?.gatewayId ? invocation.policyExplanation?.delegatedGatewayIssuer : undefined;
    const isDelegatedCaller = invocation?.actorType === "agent" && invocation.actorId === ctx.agentId
      && (delegated?.agentId === ctx.agentId || gatewayIssuer === ctx.agentId) && invocation.agentId !== ctx.agentId;
    const authorized = invocation && (
      (invocation.status === "executing" && (invocation.policyDecision === "allow" || (invocation.policyDecision === "require_approval" && invocation.approvalState === "approved")))
      || (invocation.status === "awaiting_approval" && invocation.policyDecision === "require_approval" && ["pending", "approved"].includes(invocation.approvalState))
    )
      && invocation.actorType === ctx.actorType && invocation.actorId === ctx.actorId && (invocation.agentId === ctx.agentId || isDelegatedCaller)
      && invocation.runId === ctx.heartbeatRunId && invocation.issueId === ctx.issueId && invocation.gatewayId === ctx.gatewayId
      && invocation.applicationId === ctx.applicationId && invocation.connectionId === ctx.connectionId
      && invocation.catalogEntryId === ctx.catalogEntryId && invocation.toolName === ctx.toolName
      && invocation.providerType === ctx.providerType && invocation.applicationKey === ctx.applicationKey
      && invocation.upstreamToolName === ctx.upstreamToolName
      && (invocation.argumentsHash === ctx.argumentsHash || invocation.argumentsHash === previewHash);
    if (!authorized) return null;
    const stored = invocation.policyExplanation?.[isDelegatedCaller ? "delegatedCallerConsumedRateAdmissions" : "consumedRateAdmissions"];
    return Array.isArray(stored) ? stored.filter((item): item is ConsumedRateAdmission => isRecord(item)
      && typeof item.policyId === "string" && CANONICAL_UUID_RE.test(item.policyId)
      && typeof item.versionHash === "string" && /^[a-f0-9]{64}$/.test(item.versionHash)) : [];
  }

  /** Revalidate claimed work and persist new rate charges before provider dispatch. */
  async function admitInvocation(
    input: ToolAccessDecisionInput,
    invocationId: string,
    claim?: ToolApprovalClaim,
    evaluate?: (
      policy: Pick<ReturnType<typeof toolAccessPolicyService>, "decide" | "writeAudit">,
      input: ToolAccessDecisionInput,
      transaction: Db,
    ) => Promise<ToolAccessDecision>,
  ): Promise<ToolAccessDecision> {
    try {
      return await db.transaction(async tx => {
        const [invocation] = await tx.select().from(toolInvocations)
          .where(and(eq(toolInvocations.companyId, input.companyId), eq(toolInvocations.id, invocationId)))
          .for("update");
        // Historical reviewed requests can still have a pending invocation.
        // Accept that state only with the exact executing claim owned by the
        // gateway, locked in the same invocation-then-request order as dispatch.
        let ownsClaim = false;
        if (claim && claim.invocationId === invocationId) {
          const [request] = await tx.select().from(toolActionRequests).where(and(
            eq(toolActionRequests.id, claim.actionRequestId),
            eq(toolActionRequests.invocationId, invocationId),
            eq(toolActionRequests.companyId, input.companyId),
          )).for("update");
          ownsClaim = request?.status === "executing" && request.updatedAt.getTime() === claim.claimedAt.getTime();
        }
        if (!invocation || (claim && !ownsClaim)
          || !(invocation.status === "executing" && invocation.policyDecision === "allow"
            || ["awaiting_approval", "executing"].includes(invocation.status)
              && invocation.policyDecision === "require_approval" && invocation.approvalState === "approved"
            || invocation.status === "awaiting_approval" && invocation.policyDecision === "require_approval"
              && invocation.approvalState === "pending" && ownsClaim)) {
          return decision("deny", "deny_policy_block", "Tool invocation admission is unavailable.", [], []);
        }
        const admissionPolicy = toolAccessPolicyService(tx, options);
        const admissionInput = { ...input, consumeRateLimit: true };
        // Composed caller/target policy must share this claim transaction so
        // either all new charges and receipts commit or all roll back.
        const result = evaluate
          ? await evaluate(admissionPolicy, admissionInput, tx as unknown as Db)
          : await admissionPolicy.decide(admissionInput, { admittedInvocationId: invocationId });
        if (!result.allowed && result.decision !== "require_approval") {
          // A later policy can reject after an earlier rate rule spent a slot.
          // Roll back both the new charges and their receipt on any rejection.
          throw new RejectedInvocationAdmission(result);
        }
        const admissions = result.policyExplanation?.consumedRateAdmissions;
        const delegatedAdmissions = result.policyExplanation?.delegatedCallerConsumedRateAdmissions;
        if (Array.isArray(admissions) || Array.isArray(delegatedAdmissions)) {
          await tx.update(toolInvocations).set({
            policyExplanation: {
              ...invocation.policyExplanation,
              ...(Array.isArray(admissions) ? { consumedRateAdmissions: admissions } : {}),
              ...(Array.isArray(delegatedAdmissions) ? { delegatedCallerConsumedRateAdmissions: delegatedAdmissions } : {}),
            },
          }).where(and(eq(toolInvocations.companyId, input.companyId), eq(toolInvocations.id, invocationId)));
        }
        return result;
      });
    } catch (error) {
      if (error instanceof RejectedInvocationAdmission) return error.decision;
      throw error;
    }
  }

  /**
   * Decides one tool access request. Pass the same `cache` to every call of a
   * batch that shares one actor and run context (for example, one tools/list
   * response) so the batch reads the shared policy inputs once.
   */
  async function decide(
    input: ToolAccessDecisionInput,
    options: { cache?: ToolAccessDecisionCache; admittedInvocationId?: string; admittedPreviewHash?: string; sharedRateDecision?: Pick<ToolAccessDecision, "policyExplanation">;
      connectionRulesOnly?: boolean;
      forListing?: boolean;
      forConnectionTest?: boolean;
      /** Receives the context of each uncached decision this call makes. */
      captureContext?: (context: DecidedToolAccessContext) => void } = {},
  ): Promise<ToolAccessDecision> {
    const consumedRateAdmissions: ConsumedRateAdmission[] = [];
    const result = await decideInternal(input, options, consumedRateAdmissions);
    return consumedRateAdmissions.length ? { ...result,
      policyExplanation: { ...result.policyExplanation, consumedRateAdmissions },
    } : result;
  }

  async function decideInternal(
    input: ToolAccessDecisionInput,
    options: { cache?: ToolAccessDecisionCache; admittedInvocationId?: string; admittedPreviewHash?: string; sharedRateDecision?: Pick<ToolAccessDecision, "policyExplanation">;
      connectionRulesOnly?: boolean;
      forListing?: boolean;
      forConnectionTest?: boolean;
      captureContext?: (context: DecidedToolAccessContext) => void },
    consumedRateAdmissions: ConsumedRateAdmission[],
  ): Promise<ToolAccessDecision> {
    const cache = input.consumeRateLimit === true || options.admittedInvocationId ? undefined : options.cache;
    const cacheState = getDecisionCacheState(cache);
    const loaded = await loadContext(input, cache, cacheState);
    if (!cache) options.captureContext?.({ input, loaded });
    if (!loaded.ok) return loaded.decision;
    const { ctx, redaction } = loaded;
    const admittedRates = options.admittedInvocationId
      ? await admittedRateLimitAdmissions(ctx, options.admittedInvocationId, input.consumeRateLimit === true ? undefined : options.admittedPreviewHash) : [];
    if (options.admittedInvocationId && input.consumeRateLimit === true && admittedRates === null) {
      return decision("deny", "deny_policy_block", "Tool invocation no longer matches this admission.", [], []);
    }
    if (input.consumeRateLimit === true) consumedRateAdmissions.push(...(admittedRates ?? []));
    let advisoryTestContext: ToolAccessContext | null = null;
    if (options.forConnectionTest && ctx.githubAdvisoryAccessRequired && ctx.actorType === "user" && ctx.agentId) {
      const [agent] = await db.select({ permissions: agents.permissions }).from(agents)
        .where(and(eq(agents.companyId, ctx.companyId), eq(agents.id, ctx.agentId)));
      if (agent) {
        const trust = resolveCoreTrustPreset({ companyId: ctx.companyId, agent: { companyId: ctx.companyId, permissions: agent.permissions } });
        advisoryTestContext = { ...ctx, actorType: "agent", actorId: ctx.agentId, lowTrust: trust.kind !== "standard" };
      }
    }
    const accessSubject = advisoryTestContext ?? ctx;
    const lowTrust = Boolean(accessSubject.lowTrust);
    let connectionBoundary: ConnectionAccessBoundary | null;
    if (advisoryTestContext) {
      connectionBoundary = await connectionAccessBoundary(advisoryTestContext, cache, cacheState);
    } else if (ctx.actorType !== "agent" || !ctx.connectionId) {
      connectionBoundary = null;
    } else if (
      cacheState
      && cacheState.lastBoundaryCompanyId === ctx.companyId
      && cacheState.lastBoundaryAgentId === ctx.agentId
      && cacheState.lastBoundaryConnectionId === ctx.connectionId
      && cacheState.lastBoundaryValue !== undefined
    ) {
      connectionBoundary = cacheState.lastBoundaryValue;
    } else if (cacheState) {
      const boundaryKey = `connection-access-boundary:${ctx.companyId}:${ctx.agentId ?? "none"}:${ctx.connectionId}`;
      const cachedBoundary = cacheState.resolved.get(boundaryKey) as ConnectionAccessBoundary | null | undefined;
      connectionBoundary = cachedBoundary !== undefined
        ? cachedBoundary
        : await connectionAccessBoundary(ctx, cache, cacheState);
      cacheState.lastBoundaryCompanyId = ctx.companyId;
      cacheState.lastBoundaryAgentId = ctx.agentId;
      cacheState.lastBoundaryConnectionId = ctx.connectionId;
      cacheState.lastBoundaryValue = connectionBoundary;
    } else {
      connectionBoundary = await connectionAccessBoundary(ctx, cache, cacheState);
    }
    if (ctx.actorType === "agent" && ctx.connectionId && ctx.connectionTransport === "plugin"
      && !(ctx.lowTrust ? connectionBoundary?.installedDirectlyForAgent : connectionBoundary?.installedForAgent)) {
      return decision("deny", "deny_connection_not_installed",
        "This connection is not installed for this agent.", [], [], { redactionPlan: redaction.redactionPlan });
    }
    const blockedByConnectionInstall = isConnectionBlockedForAgent(connectionBoundary, lowTrust);
    let profileState: EffectiveProfileState | undefined;
    let effectiveProfileKey: string | undefined;
    if (
      cacheState
      && cacheState.lastEffCompanyId === ctx.companyId
      && cacheState.lastEffAgentId === ctx.agentId
      && cacheState.lastEffResponsibleUserId === (ctx.responsibleUserId ?? null)
      && cacheState.lastEffProjectId === ctx.projectId
      && cacheState.lastEffRoutineId === ctx.routineId
      && cacheState.lastEffIssueId === ctx.issueId
      && cacheState.lastEffGatewayId === ctx.gatewayId
      && cacheState.lastEffConnectionId === ctx.connectionId
      && cacheState.lastEffLowTrust === lowTrust
      && cacheState.lastEffState !== undefined
    ) {
      profileState = cacheState.lastEffState;
    } else if (cacheState) {
      effectiveProfileKey = `${ctx.companyId}\0${ctx.agentId ?? "\x01"}\0${ctx.responsibleUserId ?? "\x01"}\0${ctx.projectId ?? "\x01"}\0${ctx.routineId ?? "\x01"}\0${ctx.issueId ?? "\x01"}\0${ctx.gatewayId ?? "\x01"}\0${ctx.connectionId ?? "\x01"}\0${lowTrust ? "lt" : "std"}`;
      profileState = cacheState.effectiveProfilesResolved.get(effectiveProfileKey);
    }
    const enabledPoliciesKey = `enabled-policies:${ctx.companyId}`;
    let enabledPolicies: PolicySelectorIndex<EnabledToolPolicy> | undefined;
    if (cacheState && cacheState.lastCompanyId === ctx.companyId && cacheState.lastEnabledPolicies !== undefined) {
      enabledPolicies = cacheState.lastEnabledPolicies;
    } else if (cacheState) {
      enabledPolicies = cacheState.resolved.get(enabledPoliciesKey) as PolicySelectorIndex<EnabledToolPolicy> | undefined;
    }
    if (profileState === undefined || enabledPolicies === undefined) {
      const [resolvedProfileState, resolvedEnabledPolicies] = await Promise.all([
        profileState !== undefined
          ? Promise.resolve(profileState)
          : effectiveProfiles(accessSubject, cache, cacheState, effectiveProfileKey),
        enabledPolicies !== undefined
          ? Promise.resolve(enabledPolicies)
          : cachedRead(cache, cacheState, enabledPoliciesKey, async () => indexEnabledToolPolicies(
              await db.select().from(toolPolicies).where(and(eq(toolPolicies.companyId, ctx.companyId), eq(toolPolicies.enabled, true))).orderBy(asc(toolPolicies.priority), asc(toolPolicies.createdAt)))),
      ]);
      profileState = resolvedProfileState;
      enabledPolicies = resolvedEnabledPolicies;
    }
    if (cacheState) {
      if (effectiveProfileKey !== undefined) {
        cacheState.lastEffCompanyId = ctx.companyId;
        cacheState.lastEffAgentId = ctx.agentId;
        cacheState.lastEffResponsibleUserId = ctx.responsibleUserId ?? null;
        cacheState.lastEffProjectId = ctx.projectId;
        cacheState.lastEffRoutineId = ctx.routineId;
        cacheState.lastEffIssueId = ctx.issueId;
        cacheState.lastEffGatewayId = ctx.gatewayId;
        cacheState.lastEffConnectionId = ctx.connectionId;
        cacheState.lastEffLowTrust = lowTrust;
        cacheState.lastEffState = profileState;
      }
      if (cacheState.lastCompanyId !== ctx.companyId) {
        cacheState.lastCompanyId = ctx.companyId;
        cacheState.lastActiveCatalogTools = undefined;
      }
      cacheState.lastEnabledPolicies = enabledPolicies;
    }
    const effectiveProfileIds = profileState.effectiveProfileIds.slice();
    const permittingProfiles = blockedByConnectionInstall
      ? []
      : selectPermittingProfiles(profileState.profiles, profileState.entriesByProfile, accessSubject);
    const permittedByProfile = permittingProfiles.length > 0;
    let scopedAdvisoryPolicy: typeof toolPolicies.$inferSelect | undefined;
    if (ctx.githubAdvisoryAccessRequired) {
      const { connectionId, catalogEntryId } = ctx;
      const repository = options.forListing ? null : githubAdvisoryRepositoryFromArguments(ctx.arguments);
      const scopedMatch = accessSubject.actorType === "agent" && connectionId && catalogEntryId
        ? enabledPolicies.candidates(accessSubject).find(({ policy, selector }) => {
            if (!selector.matches(accessSubject)) return false;
            const grant = githubAdvisoryAccessFromPolicy(policy, connectionId, catalogEntryId, ctx.catalogVersionHash);
            return grant && grant.agentId === ctx.agentId && (options.forListing || grant.repository === repository);
          })
        : undefined;
      if (!scopedMatch || !connectionBoundary?.installedForAgent || blockedByConnectionInstall
        || ctx.catalogStatus !== "active" || !isLowTrustReadOnlyTool(ctx.riskLevel, input.request.sideEffecting)) {
        return decision("deny", "deny_policy_block",
          "This agent needs repository-scoped permission to list security advisories.",
          effectiveProfileIds, [], { redactionPlan: redaction.redactionPlan });
      }
      scopedAdvisoryPolicy = scopedMatch.policy;
    }
    const policyMatch = matchEnabledToolPolicies(enabledPolicies, ctx);
    const advisoryTestMatch = advisoryTestContext && matchEnabledToolPolicies(enabledPolicies, advisoryTestContext);
    const invalidMatch = "unsupportedConditions" in policyMatch ? policyMatch
      : advisoryTestMatch && "unsupportedConditions" in advisoryTestMatch ? advisoryTestMatch : null;
    if (invalidMatch) {
      const { policy, issues } = invalidMatch.unsupportedConditions;
      return decision(
        "deny",
        "deny_policy_block",
        "Tool access denied because a matching policy uses unsupported runtime conditions.",
        effectiveProfileIds,
        [policy.id],
        {
          redactionPlan: redaction.redactionPlan,
          policyExplanation: {
            policyId: policy.id,
            policyType: policy.policyType,
            selectorMatched: true,
            conditionsError: issues,
          },
        },
      );
    }
    const viewerPolicies = "matching" in policyMatch ? policyMatch.matching : [];
    const matchingPolicies = advisoryTestMatch && "matching" in advisoryTestMatch
      ? [...new Map([...viewerPolicies, ...advisoryTestMatch.matching].map((match) => [match.policy.id, match])).values()]
        .sort((left, right) => left.policy.priority - right.policy.priority || left.policy.createdAt.getTime() - right.policy.createdAt.getTime())
      : viewerPolicies;
    if (matchingPolicies.length > 0) {
      const explicitBlock = matchingPolicies.find(({ policy }) => policy.policyType === "block");
      if (ctx.githubAdvisoryAccessRequired && explicitBlock) {
        return decision("deny", "deny_policy_block",
          explicitBlock.policy.description ?? "Tool access is blocked by policy.",
          effectiveProfileIds, [explicitBlock.policy.id], { redactionPlan: redaction.redactionPlan });
      }
      for (const { policy, conditionEvaluation } of matchingPolicies) {
        if (scopedAdvisoryPolicy && (policy.policyType === "allow" || policy.policyType === "trust_rule")) continue;
        const policyExplanation = {
          policyId: policy.id,
          policyType: policy.policyType,
          selectorMatched: true,
          conditionsMatched: conditionEvaluation.matchedGroups,
        };
        if (unsupportedRuntimePolicyType(policy.policyType)) {
          return decision(
            "deny",
            "deny_policy_block",
            "Tool access denied because a matching policy uses unsupported runtime semantics.",
            effectiveProfileIds,
            [policy.id],
            { redactionPlan: redaction.redactionPlan, policyExplanation },
          );
        }
        if (policy.policyType === "block") {
          return decision("deny", "deny_policy_block", policy.description ?? "Tool access is blocked by policy.", effectiveProfileIds, [policy.id], { redactionPlan: redaction.redactionPlan, policyExplanation });
        }
        if (options.connectionRulesOnly && (["rate_limit", "trust_rule", "allow"].includes(policy.policyType) || !permittedByProfile)) continue;
        if (policy.policyType === "rate_limit") {
          if (!rateLimitRule(policy)) {
            return decision(
              "deny",
              "deny_policy_block",
              "Tool access denied because a matching rate-limit policy has invalid runtime config.",
              effectiveProfileIds,
              [policy.id],
              { redactionPlan: redaction.redactionPlan, policyExplanation },
            );
          }
          const versionHash = ratePolicyVersionHash(policy);
          if (admittedRates?.some(admission => admission.policyId === policy.id && admission.versionHash === versionHash)) continue;
          const shared = options.sharedRateDecision?.policyExplanation?.consumedRateAdmissions;
          const bucketKey = `${policy.id}:${rateBucket(rateLimitRule(policy)!, ctx)}`;
          if (Array.isArray(shared) && shared.some(item => isRecord(item)
            && item.policyId === policy.id && item.versionHash === versionHash && item.bucketKey === bucketKey)) {
            if (input.consumeRateLimit === true) consumedRateAdmissions.push({ policyId: policy.id, versionHash, bucketKey });
            continue;
          }
          const state = await enforceRateLimit(policy, ctx, input.consumeRateLimit === true);
          if (state?.limited) {
            return decision("rate_limited", "rate_limited", "Tool access rate limit exceeded.", effectiveProfileIds, [policy.id], { rateLimitState: state, redactionPlan: redaction.redactionPlan, policyExplanation });
          }
          if (state && input.consumeRateLimit === true) consumedRateAdmissions.push({ policyId: policy.id, versionHash, bucketKey: state.bucketKey });
          continue;
        }
        if (policy.policyType === "trust_rule") {
          if (blockedByConnectionInstall) continue;
          const rule = trustRuleConfig(policy);
          if (!rule || !trustRuleIsActive(policy)) continue;
          if (!argumentFiltersMatch(rule.argumentFilters, ctx)) continue;
          if (explicitBlock) return decision("deny", "deny_policy_block", explicitBlock.policy.description ?? "Tool access is blocked by policy.", effectiveProfileIds, [explicitBlock.policy.id], { redactionPlan: redaction.redactionPlan });

          if (trustRuleNeedsReview(policy, ctx)) {
            return decision(
              "require_approval",
              "requires_review_changed_tool",
              "Tool definition changed or was quarantined after this trust rule was created; review is required.",
              effectiveProfileIds,
              [policy.id],
              { redactionPlan: redaction.redactionPlan, policyExplanation },
            );
          }
          if (
            ctx.lowTrust
            && !isLowTrustAutoAllowedTool(ctx, input.request.sideEffecting)
            && !isExplicitHumanAgentToolPolicy(policy, ctx)
          ) {
            return decision(
              "require_approval",
              "requires_approval_policy",
              "Low-trust executions require human approval before running write or destructive app tools.",
              effectiveProfileIds,
              [policy.id],
              { redactionPlan: redaction.redactionPlan, policyExplanation },
            );
          }
          if (input.consumeRateLimit === true && !options.admittedInvocationId) {
            await recordTrustRuleHit(policy, ctx, redaction);
          }
          return decision("allow", "allow_trust_rule", policy.description ?? "Tool access allowed by trust rule.", effectiveProfileIds, [policy.id], { redactionPlan: redaction.redactionPlan, policyExplanation });
        }
        if (policy.policyType === "require_approval") {
          const source = policy.config?.source;
          if (source === "app_gallery_finish" && !permittedByProfile) continue;
          if (source === "connection_intent") {
            if (!permittedByProfile) continue;
            const intentConnectionId = typeof policy.config?.connectionId === "string" ? policy.config.connectionId : null;
            const intentAgentId = typeof policy.config?.agentId === "string" ? policy.config.agentId : null;
            if (intentConnectionId && intentAgentId) {
              const expectedProfileKey = `connection-intent:${intentConnectionId}:${intentAgentId}`;
              const hasPermittingIntentProfile = permittingProfiles.some((profile) =>
                profile.profileKey === expectedProfileKey
                && isConnectionAccessProfile(profile, intentConnectionId),
              );
              if (!hasPermittingIntentProfile) continue;
            }
          }
          if (blockedByConnectionInstall) {
            if (explicitBlock) {
              return decision("deny", "deny_policy_block", explicitBlock.policy.description ?? "Tool access is blocked by policy.", effectiveProfileIds, [explicitBlock.policy.id], { redactionPlan: redaction.redactionPlan });
            }
            return decision("deny", "deny_connection_not_installed",
              "This connection is not installed for this agent.", effectiveProfileIds, [], { redactionPlan: redaction.redactionPlan });
          }
          if (policy.config?.source === "connection_intent" && explicitBlock) {
            return decision("deny", "deny_policy_block", explicitBlock.policy.description ?? "Tool access is blocked by policy.", effectiveProfileIds, [explicitBlock.policy.id], { redactionPlan: redaction.redactionPlan });
          }
          return decision("require_approval", "requires_approval_policy", policy.description ?? "Tool access requires approval.", effectiveProfileIds, [policy.id], { redactionPlan: redaction.redactionPlan, policyExplanation });
        }
        if (policy.policyType === "allow") {
          if (ctx.lowTrust && blockedByConnectionInstall) continue;
          if (
            ctx.lowTrust
            && !isLowTrustAutoAllowedTool(ctx, input.request.sideEffecting)
            && !isExplicitHumanAgentToolPolicy(policy, ctx)
          ) {
            return decision(
              "require_approval",
              "requires_approval_policy",
              "Low-trust executions require human approval before running write or destructive app tools.",
              effectiveProfileIds,
              [policy.id],
              { redactionPlan: redaction.redactionPlan, policyExplanation },
            );
          }
          return decision("allow", "allow_policy", "Tool access allowed by policy.", effectiveProfileIds, [policy.id], { redactionPlan: redaction.redactionPlan, policyExplanation });
        }
      }
    }
    if (scopedAdvisoryPolicy) {
      const policy = scopedAdvisoryPolicy;
      const policyExplanation = { policyId: policy.id, policyType: policy.policyType, selectorMatched: true };
      const details = { redactionPlan: redaction.redactionPlan, policyExplanation };
      return policy.policyType === "require_approval"
        ? decision("require_approval", "requires_approval_policy", "Tool access requires approval.", effectiveProfileIds, [policy.id], details)
        : decision("allow", "allow_policy", "Tool access allowed by policy.", effectiveProfileIds, [policy.id], details);
    }
    if (ctx.lowTrust && blockedByConnectionInstall) {
      return decision("deny", "deny_connection_not_installed",
        "This connection is not installed for this agent.", effectiveProfileIds, [], { redactionPlan: redaction.redactionPlan });
    }
    const governedByConnectionProfile = ctx.actorType === "agent" && !!ctx.connectionId && (
      ctx.lowTrust
      || Boolean(connectionBoundary?.requiresInstall || connectionBoundary?.hasManagedProfile)
      || profileState.hasConnectionAccessProfile
      || profileState.entryConnectionIds.has(ctx.connectionId)
      || anyProfileEntriesMatch(profileState.profiles, profileState.entriesByProfile, ctx)
    );
    let grantedExplicitly = false;
    const grantPrincipalType = ctx.actorType === "agent" ? "agent" : ctx.actorType === "user" ? "user" : null;
    const grantPrincipalId = ctx.actorType === "agent" ? ctx.agentId : ctx.actorId;
    if (grantPrincipalType && grantPrincipalId) {
      if (cacheState) {
        let cachedGrants =
          cacheState.lastGrantCompanyId === ctx.companyId
          && cacheState.lastGrantPrincipalType === grantPrincipalType
          && cacheState.lastGrantPrincipalId === grantPrincipalId
            ? cacheState.lastGrantRows
            : undefined;
        if (cachedGrants === undefined) {
          const grantKey = `tool-grants:${ctx.companyId}:${grantPrincipalType}:${grantPrincipalId}`;
          cachedGrants = cacheState.resolved.get(grantKey) as Array<typeof principalPermissionGrants.$inferSelect> | undefined;
          if (cachedGrants !== undefined) {
            cacheState.lastGrantCompanyId = ctx.companyId;
            cacheState.lastGrantPrincipalType = grantPrincipalType;
            cacheState.lastGrantPrincipalId = grantPrincipalId;
            cacheState.lastGrantRows = cachedGrants;
          }
        }
        if (cachedGrants !== undefined) {
          for (let i = 0; i < cachedGrants.length; i += 1) {
            const grant = cachedGrants[i]!;
            if ((!governedByConnectionProfile || isToolTargetedGrant(grant.scope)) && scopeAllowsTool(grant.scope, ctx)) {
              grantedExplicitly = true;
              break;
            }
          }
        } else {
          grantedExplicitly = await explicitGrant(ctx, cache, { toolTargetedOnly: governedByConnectionProfile }, cacheState);
        }
      } else {
        grantedExplicitly = await explicitGrant(ctx, cache, { toolTargetedOnly: governedByConnectionProfile }, cacheState);
      }
    }
    if (grantedExplicitly) {
      if (ctx.lowTrust && !isLowTrustAutoAllowedTool(ctx, input.request.sideEffecting)) {
        return decision(
          "require_approval",
          "requires_approval_policy",
          "Low-trust executions require human approval before running write or destructive app tools.",
          effectiveProfileIds,
          [],
          { redactionPlan: redaction.redactionPlan },
        );
      }
      return decision("allow", "allow_explicit_grant", "Tool access allowed by explicit grant.", effectiveProfileIds, [], { redactionPlan: redaction.redactionPlan });
    }
    if (blockedByConnectionInstall) {
      return decision("deny", "deny_connection_not_installed",
        "This connection is not installed for this agent.", effectiveProfileIds, [], { redactionPlan: redaction.redactionPlan });
    }

    const allowedByProfile = profileState.hasTimeWindowConditions
      ? selectPermittingProfiles(profileState.profiles, profileState.entriesByProfile, ctx).length > 0
      : permittedByProfile;
    if (allowedByProfile) {
      if (ctx.lowTrust && !isLowTrustAutoAllowedTool(ctx, input.request.sideEffecting)) {
        return decision(
          "require_approval",
          "requires_approval_policy",
          "Low-trust executions require human approval before running write or destructive app tools.",
          effectiveProfileIds,
          [],
          { redactionPlan: redaction.redactionPlan },
        );
      }
      return decision("allow", "allow_profile", "Tool access allowed by effective profile.", effectiveProfileIds, [], { redactionPlan: redaction.redactionPlan });
    }

    return decision("deny", "deny_default", "No effective tool profile, grant, or allow policy permits this call.", effectiveProfileIds, [], { redactionPlan: redaction.redactionPlan });
  }

  async function writeAudit(
    input: ToolAccessDecisionInput,
    accessDecision: ToolAccessDecision,
    eventType: ToolAuditEventType = "policy_decision",
    decidedContext?: DecidedToolAccessContext,
  ) {
    const loaded = await decidedOrLoadedContext(input, decidedContext);
    const redaction = loaded.redaction;
    const ctx = loaded.ok ? loaded.ctx : {
      companyId: input.companyId,
      actorType: input.actor.actorType,
      actorId: input.actor.actorId,
      agentId: input.actor.agentId ?? null,
      issueId: input.runContext?.issueId ?? null,
      gatewayId: input.runContext?.gatewayId ?? null,
      runId: input.runContext?.heartbeatRunId ?? null,
      connectionId: input.request.connectionId ?? null,
      catalogEntryId: input.request.catalogEntryId ?? null,
      applicationId: input.request.applicationId ?? null,
      providerType: input.request.providerType ?? null,
      applicationKey: input.request.applicationKey ?? null,
      upstreamToolName: input.request.upstreamToolName ?? null,
      toolName: input.request.toolName,
      riskLevel: input.request.riskLevel ?? null,
    };
    const runId = "runId" in ctx ? ctx.runId : ctx.heartbeatRunId;
    try {
      const [legacyAuditEvent] = await db.insert(toolAccessAuditEvents).values({
        companyId: input.companyId,
        connectionId: ctx.connectionId,
        catalogEntryId: ctx.catalogEntryId,
        actorType: ctx.actorType,
        actorId: ctx.actorId,
        action: `tool_access.${eventType}`,
        outcome: accessDecision.allowed ? "success" : "denied",
        reasonCode: accessDecision.reasonCode,
        details: {
          decision: accessDecision.decision,
          matchedPolicyIds: accessDecision.matchedPolicyIds,
          effectiveProfileIds: accessDecision.effectiveProfileIds,
          applicationId: ctx.applicationId,
          applicationKey: ctx.applicationKey,
          providerType: ctx.providerType,
          upstreamToolName: ctx.upstreamToolName,
          agentId: ctx.agentId,
          issueId: ctx.issueId,
          runId,
          toolName: ctx.toolName,
          riskLevel: ctx.riskLevel,
          argumentsSummary: redaction.summary,
          redactionPlan: redaction.redactionPlan,
          policyExplanation: accessDecision.policyExplanation ?? null,
          rateLimitState: accessDecision.rateLimitState ?? null,
        },
      }).returning();
      const toolCallEventParents = [
        ...parentRows(heartbeatRuns, [runId]),
        ...parentRows(agents, [ctx.agentId]),
        ...parentRows(issues, [ctx.issueId]),
        ...parentRows(companies, [input.companyId]),
        ...parentRows(toolConnections, [ctx.connectionId]),
        ...parentRows(toolApplications, [ctx.applicationId]),
        ...parentRows(toolCatalogEntries, [ctx.catalogEntryId]),
      ];
      const [toolCallEvent] = await writeOwnedWithParentLocks(db, toolCallEventParents, runner => runner.insert(toolCallEvents).values({
        companyId: input.companyId,
        eventType: eventType as typeof toolCallEvents.$inferInsert["eventType"],
        actorType: ctx.actorType,
        actorId: ctx.actorId,
        agentId: ctx.agentId,
        runId,
        issueId: ctx.issueId,
        applicationId: ctx.applicationId,
        connectionId: ctx.connectionId,
        catalogEntryId: ctx.catalogEntryId,
        toolName: ctx.toolName,
        decision: accessDecision.decision,
        matchedPolicyIds: accessDecision.matchedPolicyIds,
        reasonCode: accessDecision.reasonCode,
        outcome: auditOutcome(accessDecision),
        argumentsSummary: redaction.summary,
        requestHash: redaction.summary.sha256 ?? null,
        requestSummary: redaction.summary,
        redactionPlan: redaction.redactionPlan,
        rateLimitState: accessDecision.rateLimitState ?? null,
        metadata: {
          legacyAuditEventId: legacyAuditEvent.id,
          effectiveProfileIds: accessDecision.effectiveProfileIds,
          explanation: accessDecision.explanation,
          policyExplanation: accessDecision.policyExplanation ?? null,
          providerType: ctx.providerType,
          applicationKey: ctx.applicationKey,
          upstreamToolName: ctx.upstreamToolName,
          riskLevel: ctx.riskLevel,
        },
      }).returning());
      return { legacyAuditEvent, toolCallEvent };
    } catch (error) {
      await recordToolRuntimeAuditWriteFailure(db, input.companyId);
      throw error;
    }
  }

  async function findInvocationByKey(companyId: string, idempotencyKey: string) {
    const [existing] = await db.select().from(toolInvocations).where(and(
      eq(toolInvocations.companyId, companyId),
      eq(toolInvocations.idempotencyKey, idempotencyKey),
    ));
    return existing;
  }

  async function recordInvocation(
    input: ToolAccessDecisionInput,
    accessDecision: ToolAccessDecision,
    recordOptions?: { claimIdempotencyKey?: boolean; decidedContext?: DecidedToolAccessContext },
  ) {
    const loaded = await decidedOrLoadedContext(input, recordOptions?.decidedContext);
    if (!loaded.ok) throw new Error("Cannot record invocation for invalid tool access context");
    const { ctx, redaction } = loaded;
    const requestIdentityHash = input.request.sideEffecting || accessDecision.decision === "require_approval"
      ? toolRequestIdentityHash(input.request.arguments, options.toolActionSigningSecret)
      : null;
    const argumentsHash = input.request.sideEffecting ? requestIdentityHash! : ctx.argumentsHash;
    const sessionOpener = input.runContext?.sessionOpenedByUserId ?? null;
    const unscopedIdempotencyKey = input.request.idempotencyKey
      ?? (input.request.sideEffecting ? sideEffectIdempotencyKey(ctx, requestIdentityHash!) : null);
    const idempotencyKey = unscopedIdempotencyKey && sessionOpener
      ? `${unscopedIdempotencyKey}:opened_by:${sha256(sessionOpener)}`
      : unscopedIdempotencyKey;
    if (idempotencyKey) {
      const existing = await findInvocationByKey(input.companyId, idempotencyKey);
      if (existing) return { invocation: existing, replayed: true, actionRequest: null };
    }
    const unattributedEarlierOperation = () => conflict(
      "An earlier operation with this request cannot be attributed to the person who opened this session. Reconcile it before retrying; use a new explicit idempotency key only for an intentional new operation.",
      { reasonCode: "legacy_tool_idempotency_unverifiable" },
    );
    if (sessionOpener && unscopedIdempotencyKey) {
      const [unscoped] = await db.select().from(toolInvocations).where(and(
        eq(toolInvocations.companyId, input.companyId),
        eq(toolInvocations.idempotencyKey, unscopedIdempotencyKey),
      ));
      if (unscoped) {
        const opener = invocationOpener(unscoped);
        if (opener === sessionOpener) return { invocation: unscoped, replayed: true, actionRequest: null };
        if (opener === null) throw unattributedEarlierOperation();
      }
    }
    if (input.request.sideEffecting && input.request.idempotencyKey == null) {
      // Before complete request identities, default keys used shortened and
      // redacted preview hashes. Check both historical key-redaction variants
      // so upgrading cannot silently repeat a completed or uncertain write.
      const legacyKeys = [...new Set([
        requestIdentityHash!,
        redaction.summary.sha256!,
        summarizeAndRedact(input.request.arguments, false).summary.sha256!,
      ].map(hash => sideEffectIdempotencyKey(ctx, hash, 1)))];
      const legacyInvocations = legacyKeys.length ? await db.select().from(toolInvocations).where(and(
        eq(toolInvocations.companyId, input.companyId),
        inArray(toolInvocations.idempotencyKey, legacyKeys),
      )) : [];
      for (const legacy of legacyInvocations) {
        if (sessionOpener) {
          const opener = invocationOpener(legacy);
          if (opener === null) throw unattributedEarlierOperation();
          if (opener !== sessionOpener) continue;
        } else if (legacy.actorType !== ctx.actorType || legacy.actorId !== ctx.actorId || legacy.agentId !== ctx.agentId) {
          throw conflict("An earlier operation belongs to another actor. Reconcile it before retrying; use a new explicit idempotency key only for an intentional new operation.",
            { reasonCode: "legacy_tool_idempotency_unverifiable" });
        }
        // An interim complete-identity row may still have the old key prefix.
        // Its digest covers the full request when it differs from its preview.
        if (legacy.argumentsSummary?.sha256 && legacy.argumentsHash === requestIdentityHash
            && legacy.argumentsHash !== legacy.argumentsSummary.sha256) {
          return { invocation: legacy, replayed: true, actionRequest: null };
        }
        const [actionRequest] = await db.select({ signedArguments: toolActionRequests.signedArguments })
          .from(toolActionRequests).where(and(eq(toolActionRequests.companyId, input.companyId),
            eq(toolActionRequests.invocationId, legacy.id))).limit(1);
        const original = actionRequest?.signedArguments
          ? readSignedToolArgumentsPayload({ signedArguments: actionRequest.signedArguments,
            invocationId: legacy.id, toolName: legacy.toolName, signingSecret: options.toolActionSigningSecret })
          : completeLegacyArguments(legacy);
        if (!original) throw conflict(
          "An earlier operation has incomplete saved arguments. Reconcile its result before retrying; use a new explicit idempotency key only for an intentional new operation.",
          { reasonCode: "legacy_tool_idempotency_unverifiable", invocationId: legacy.id },
        );
        if (canonicalToolArguments(original.arguments) === canonicalToolArguments(input.request.arguments)) {
          return { invocation: legacy, replayed: true, actionRequest: null };
        }
      }
    }
    const status = accessDecision.decision === "allow"
      ? "authorized"
      : accessDecision.decision === "require_approval"
        ? "awaiting_approval"
        : accessDecision.decision === "rate_limited"
          ? "rate_limited"
          : "denied";
    const gatewayTokenId = input.runContext?.gatewayTokenId ?? null;
    const invocationValues: PgInsertValue<typeof toolInvocations> = {
      companyId: ctx.companyId,
      idempotencyKey: recordOptions?.claimIdempotencyKey === false ? null : idempotencyKey,
      actorType: ctx.actorType,
      actorId: ctx.actorId,
      agentId: ctx.agentId,
      issueId: ctx.issueId,
      runId: ctx.heartbeatRunId,
      gatewayId: ctx.gatewayId,
      ...(gatewayTokenId ? { gatewayTokenId: sql`(select ${toolMcpGatewayTokens.id} from ${toolMcpGatewayTokens}
        where ${toolMcpGatewayTokens.id} = ${gatewayTokenId} and ${toolMcpGatewayTokens.companyId} = ${ctx.companyId}
          and ${toolMcpGatewayTokens.gatewayId} = ${ctx.gatewayId})` } : {}),
      applicationId: ctx.applicationId,
      connectionId: ctx.connectionId,
      catalogEntryId: ctx.catalogEntryId,
      catalogVersionHash: ctx.catalogVersionHash,
      catalogSchemaHash: ctx.catalogSchemaHash,
      providerType: ctx.providerType,
      applicationKey: ctx.applicationKey,
      upstreamToolName: ctx.upstreamToolName,
      riskLevel: ctx.riskLevel,
      toolName: ctx.toolName,
      argumentsHash,
      argumentsSummary: redaction.summary,
      policyDecision: accessDecision.decision,
      policyExplanation: accessDecision.policyExplanation ?? null,
      matchedPolicyIds: accessDecision.matchedPolicyIds,
      approvalState: accessDecision.decision === "require_approval" ? "pending" : "not_required",
      status,
      errorCode: accessDecision.allowed || accessDecision.decision === "require_approval" ? null : accessDecision.reasonCode,
      errorMessage: accessDecision.allowed || accessDecision.decision === "require_approval" ? null : accessDecision.explanation,
      completedAt: accessDecision.allowed || accessDecision.decision === "require_approval" ? null : new Date(),
    };
    // The insert share-locks these parents. Runner authorization locks the
    // run and then the agent FOR UPDATE, so parallel calls from one run can
    // make it a deadlock victim (PAPERCLIP-BACKEND-D7). A lost attempt rolled
    // back completely and is retried under the parent locks.
    const invocationParents = [
      ...parentRows(heartbeatRuns, [ctx.heartbeatRunId]),
      ...parentRows(agents, [ctx.agentId]),
      ...parentRows(issues, [ctx.issueId]),
      ...parentRows(companies, [ctx.companyId]),
      ...parentRows(toolConnections, [ctx.connectionId]),
      ...parentRows(toolApplications, [ctx.applicationId]),
      ...parentRows(toolCatalogEntries, [ctx.catalogEntryId]),
      ...parentRows(toolMcpGateways, [ctx.gatewayId]),
      ...parentRows(toolMcpGatewayTokens, [gatewayTokenId]),
    ];
    const [invocation] = await writeOwnedWithParentLocks(db, invocationParents,
      runner => runner.insert(toolInvocations).values(invocationValues).returning());
    let actionRequest = null;
    if (accessDecision.decision === "require_approval") {
      [actionRequest] = await db.insert(toolActionRequests).values({
        companyId: ctx.companyId,
        invocationId: invocation.id,
        issueId: ctx.issueId,
        status: "pending",
        canonicalArgumentsHash: requestIdentityHash!,
        canonicalArgumentsSummary: redaction.summary,
        requestedByAgentId: ctx.actorType === "agent" ? ctx.actorId : null,
        requestedByUserId: ctx.actorType === "user" ? ctx.actorId : null,
      }).returning();
    }
    return { invocation, replayed: false, actionRequest };
  }

  async function matchingApprovedActionRequestCount(input: {
    companyId: string;
    invocation: typeof toolInvocations.$inferSelect;
    filters: ToolTrustRuleArgumentFilters;
    selectors: Record<string, unknown>;
  }) {
    const rows = await db
      .select()
      .from(toolActionRequests)
      .where(and(eq(toolActionRequests.companyId, input.companyId), inArray(toolActionRequests.status, ["approved", "executed"])));
    if (rows.length === 0) return 0;
    const invocationIds = rows.map((row) => row.invocationId);
    const invocations = await db
      .select()
      .from(toolInvocations)
      .where(and(eq(toolInvocations.companyId, input.companyId), inArray(toolInvocations.id, invocationIds)));
    const byId = new Map(invocations.map((row) => [row.id, row]));
    const issueIds = [...new Set(invocations.map((row) => row.issueId).filter((id): id is string => Boolean(id)))];
    const issueRows = issueIds.length > 0
      ? await db
        .select({ id: issues.id, projectId: issues.projectId })
        .from(issues)
        .where(and(eq(issues.companyId, input.companyId), inArray(issues.id, issueIds)))
      : [];
    const issueProjectById = new Map(issueRows.map((row) => [row.id, row.projectId]));
    const allowedHashes = new Set([
      ...(input.filters.allowedHashes ?? []),
      ...(input.filters.exactHash ? [input.filters.exactHash] : []),
      ...(input.invocation.argumentsHash ? [input.invocation.argumentsHash] : []),
    ]);
    return rows.filter((row) => {
      const invocation = byId.get(row.invocationId);
      if (!invocation) return false;
      if (invocation.toolName !== input.invocation.toolName) return false;
      if (invocation.applicationId !== input.invocation.applicationId) return false;
      if (invocation.connectionId !== input.invocation.connectionId) return false;
      if (invocation.catalogEntryId !== input.invocation.catalogEntryId) return false;
      if (invocation.catalogVersionHash !== input.invocation.catalogVersionHash) return false;
      if (invocation.catalogSchemaHash !== input.invocation.catalogSchemaHash) return false;
      if (!selectorMatches(input.selectors, {
        companyId: input.companyId,
        actorType: invocation.actorType as ToolAccessContext["actorType"],
        actorId: invocation.actorId ?? invocation.agentId ?? "system",
        agentId: invocation.agentId,
        heartbeatRunId: invocation.runId,
        issueId: invocation.issueId,
        projectId: invocation.issueId ? issueProjectById.get(invocation.issueId) ?? null : null,
        routineId: null,
        gatewayId: null,
        connectionTransport: null,
        agentAccessConfigured: false,
        lowTrust: false,
        applicationId: invocation.applicationId,
        connectionId: invocation.connectionId,
        catalogEntryId: invocation.catalogEntryId,
        catalogStatus: null,
        catalogVersionHash: invocation.catalogVersionHash,
        catalogSchemaHash: invocation.catalogSchemaHash,
        providerType: invocation.providerType,
        applicationKey: invocation.applicationKey,
        upstreamToolName: invocation.upstreamToolName,
        toolName: invocation.toolName,
        riskLevel: invocation.riskLevel,
        argumentsHash: invocation.argumentsHash ?? "",
        arguments: {},
      })) return false;
      if (input.filters.allowAny === true) return true;
      return Boolean(invocation.argumentsHash && allowedHashes.has(invocation.argumentsHash));
    }).length;
  }

  function trustRuleSelectors(input: {
    invocation: typeof toolInvocations.$inferSelect;
    issueProjectId: string | null;
    selectors?: ToolAccessSelector;
    scope?: CreateToolTrustRuleFromActionRequest["scope"];
  }): Record<string, unknown> {
    const selectors: Record<string, unknown> = { ...(input.selectors ?? {}) };
    const scope = input.scope ?? {};
    const apply = (key: string, value: string | null | undefined, enabled: boolean) => {
      if (!enabled || !value || selectors[key] || selectors[`${key}s`]) return;
      selectors[key] = value;
    };
    apply("agentId", input.invocation.agentId, scope.includeAgent ?? true);
    apply("projectId", input.issueProjectId, scope.includeProject ?? true);
    apply("issueId", input.invocation.issueId, scope.includeIssue === true);
    apply("applicationId", input.invocation.applicationId, scope.includeApplication ?? true);
    apply("connectionId", input.invocation.connectionId, scope.includeConnection ?? true);
    apply("catalogEntryId", input.invocation.catalogEntryId, scope.includeCatalogEntry === true);
    apply("toolName", input.invocation.toolName, scope.includeTool ?? true);
    return selectors;
  }

  const REQUIRED_REVIEWED_TRUST_RULE_SELECTOR_KEYS = [
    "agentId",
    "projectId",
    "applicationId",
    "connectionId",
    "toolName",
  ] as const;

  const OPTIONAL_REVIEWED_TRUST_RULE_SELECTOR_KEYS = ["issueId", "catalogEntryId"] as const;

  function reviewedTrustRuleSelectorValues(input: {
    invocation: typeof toolInvocations.$inferSelect;
    issueProjectId: string | null;
  }): Record<string, string> {
    const reviewed: Record<string, string> = {};
    if (input.invocation.agentId) reviewed.agentId = input.invocation.agentId;
    if (input.issueProjectId) reviewed.projectId = input.issueProjectId;
    if (input.invocation.applicationId) reviewed.applicationId = input.invocation.applicationId;
    if (input.invocation.connectionId) reviewed.connectionId = input.invocation.connectionId;
    if (input.invocation.toolName) reviewed.toolName = input.invocation.toolName;
    if (input.invocation.issueId) reviewed.issueId = input.invocation.issueId;
    if (input.invocation.catalogEntryId) reviewed.catalogEntryId = input.invocation.catalogEntryId;
    return reviewed;
  }

  function exactReviewedTrustRuleFilters(invocation: typeof toolInvocations.$inferSelect): ToolTrustRuleArgumentFilters {
    if (!invocation.argumentsHash) {
      throw unprocessable("Trust rule promotion requires an exact reviewed argument hash on the source action request");
    }
    return { exactHash: invocation.argumentsHash };
  }

  function assertReviewedTrustRuleSelectors(selectors: Record<string, unknown>, reviewed: Record<string, string>) {
    const allowedKeys = new Set<string>([
      ...REQUIRED_REVIEWED_TRUST_RULE_SELECTOR_KEYS,
      ...OPTIONAL_REVIEWED_TRUST_RULE_SELECTOR_KEYS,
    ]);
    for (const [key, value] of Object.entries(selectors)) {
      if (!allowedKeys.has(key)) {
        throw unprocessable(
          `Trust rule promotion only supports the reviewed actor/tool scope. Unsupported selector '${key}'.`,
        );
      }
      const expected = reviewed[key];
      if (!expected || value !== expected) {
        throw unprocessable(
          `Trust rule promotion selector '${key}' must exactly match the reviewed scope.`,
        );
      }
    }
    for (const key of REQUIRED_REVIEWED_TRUST_RULE_SELECTOR_KEYS) {
      const expected = reviewed[key];
      if (!expected) continue;
      if (selectors[key] !== expected) {
        throw unprocessable(
          `Trust rule promotion must keep the reviewed actor/tool scope. Missing exact selector '${key}'.`,
        );
      }
    }
  }

  function assertReviewedTrustRuleArgumentFilters(
    invocation: typeof toolInvocations.$inferSelect,
    filters: ToolTrustRuleArgumentFilters | null | undefined,
  ): ToolTrustRuleArgumentFilters {
    const exact = exactReviewedTrustRuleFilters(invocation);
    if (!filters) return exact;
    if (
      filters.allowAny === true
      || filters.allowedHashes?.length
      || filters.fieldEquals
      || filters.fieldNotEquals
      || filters.fieldIn
      || filters.fieldMatches
      || filters.fieldExists?.length
      || filters.fieldAbsent?.length
    ) {
      throw unprocessable("Trust rule promotion only supports the exact reviewed argument hash.");
    }
    if (filters.exactHash !== exact.exactHash) {
      throw unprocessable("Trust rule promotion exactHash must match the reviewed argument hash.");
    }
    return exact;
  }

  async function createTrustRuleFromActionRequest(input: {
    companyId: string;
    actionRequestId: string;
    body: CreateToolTrustRuleFromActionRequest;
    actor?: { agentId?: string | null; userId?: string | null };
  }) {
    const [actionRequest] = await db
      .select()
      .from(toolActionRequests)
      .where(and(eq(toolActionRequests.id, input.actionRequestId), eq(toolActionRequests.companyId, input.companyId)))
      .limit(1);
    if (!actionRequest) throw notFound("Tool action request not found");
    if (actionRequest.status !== "approved" && actionRequest.status !== "executed") {
      throw unprocessable("Trust rules can only be created from approved or executed action requests");
    }
    const [invocation] = await db
      .select()
      .from(toolInvocations)
      .where(and(eq(toolInvocations.id, actionRequest.invocationId), eq(toolInvocations.companyId, input.companyId)))
      .limit(1);
    if (!invocation) throw notFound("Tool invocation not found");
    if (invocation.policyDecision !== "require_approval") {
      throw unprocessable("Trust rules must be promoted from approval-required tool actions");
    }
    if (invocation.catalogEntryId && !invocation.catalogVersionHash) {
      throw unprocessable("Trust rule promotion requires a reviewed tool catalog version on the source action request");
    }

    const [issue] = invocation.issueId
      ? await db
        .select({ projectId: issues.projectId })
        .from(issues)
        .where(and(eq(issues.id, invocation.issueId), eq(issues.companyId, input.companyId)))
        .limit(1)
      : [null];
    const reviewedSelectors = reviewedTrustRuleSelectorValues({
      invocation,
      issueProjectId: issue?.projectId ?? null,
    });
    const selectors = trustRuleSelectors({
      invocation,
      issueProjectId: issue?.projectId ?? null,
      selectors: input.body.selectors,
      scope: input.body.scope,
    });
    assertReviewedTrustRuleSelectors(selectors, reviewedSelectors);
    if (input.body.argumentMode === "action" && (input.actor?.agentId || !invocation.agentId || !invocation.connectionId || actionRequest.approvalId)) {
      throw unprocessable("Action-wide permission requires a human-approved agent connection action without a formal approval gate");
    }
    const filters = input.body.argumentMode === "action"
      ? { allowAny: true }
      : assertReviewedTrustRuleArgumentFilters(invocation, input.body.argumentFilters);
    const approvalThreshold = input.body.approvalThreshold ?? 2;
    const approvedCount = await matchingApprovedActionRequestCount({
      companyId: input.companyId,
      invocation,
      filters,
      selectors,
    });
    if (approvedCount < approvalThreshold) {
      throw unprocessable(`Trust rule requires ${approvalThreshold} matching approved actions in the final rule scope; found ${approvedCount}`);
    }
    const now = new Date();
    const expiresAt = isoDateOrNull(input.body.expiresAt);
    const name = input.body.name ?? `Trust ${invocation.toolName} ${actionRequest.id.slice(0, 8)}`;
    const description = input.body.description
      ?? `Progressive-autonomy trust rule promoted from action request ${actionRequest.id}.`;
    const [policy] = await db.insert(toolPolicies).values({
      companyId: input.companyId,
      name,
      description,
      policyType: "trust_rule",
      priority: input.body.priority ?? 40,
      enabled: true,
      selectors,
      config: {
        trustRule: {
          sourceActionRequestId: actionRequest.id,
          sourceInvocationId: invocation.id,
          sourceApprovalCount: approvedCount,
          approvalThreshold,
          argumentFilters: filters,
          expiresAt,
          revokedAt: null,
          hitCount: 0,
          lastHitAt: null,
          catalogVersionHash: invocation.catalogVersionHash ?? null,
          schemaHash: invocation.catalogSchemaHash ?? null,
          batchApproval: input.body.batchApproval ?? null,
        },
      },
      createdByAgentId: input.actor?.agentId ?? null,
      createdByUserId: input.actor?.userId ?? null,
      createdAt: now,
      updatedAt: now,
    }).returning();

    await db.insert(toolAccessAuditEvents).values({
      companyId: input.companyId,
      connectionId: invocation.connectionId,
      catalogEntryId: invocation.catalogEntryId,
      actorType: input.actor?.agentId ? "agent" : input.actor?.userId ? "user" : "system",
      actorId: input.actor?.agentId ?? input.actor?.userId ?? null,
      action: "tool_access.trust_rule_created",
      outcome: "success",
      reasonCode: "trust_rule_promoted_from_approval",
      details: {
        policyId: policy.id,
        actionRequestId: actionRequest.id,
        invocationId: invocation.id,
        approvalThreshold,
        approvedCount,
        selectors,
        argumentFilters: filters,
        expiresAt,
      },
    });
    await db.insert(toolCallEvents).values({
      companyId: input.companyId,
      eventType: "trust_rule_created",
      actorType: input.actor?.agentId ? "agent" : input.actor?.userId ? "user" : "system",
      actorId: input.actor?.agentId ?? input.actor?.userId ?? null,
      agentId: invocation.agentId,
      runId: invocation.runId,
      issueId: invocation.issueId,
      applicationId: invocation.applicationId,
      connectionId: invocation.connectionId,
      catalogEntryId: invocation.catalogEntryId,
      invocationId: invocation.id,
      actionRequestId: actionRequest.id,
      toolName: invocation.toolName,
      decision: "allow",
      matchedPolicyIds: [policy.id],
      reasonCode: "trust_rule_promoted_from_approval",
      outcome: "success",
      argumentsSummary: invocation.argumentsSummary,
      requestHash: invocation.argumentsHash,
      requestSummary: invocation.argumentsSummary,
      metadata: { approvalThreshold, approvedCount, selectors, expiresAt },
    });
    return policy;
  }

  async function listTrustRules(companyId: string) {
    return db
      .select()
      .from(toolPolicies)
      .where(and(eq(toolPolicies.companyId, companyId), eq(toolPolicies.policyType, "trust_rule")))
      .orderBy(desc(toolPolicies.updatedAt));
  }

  async function revokeTrustRule(input: {
    companyId: string;
    policyId: string;
    body: RevokeToolTrustRule;
    actor?: { agentId?: string | null; userId?: string | null };
  }) {
    const [existing] = await db
      .select()
      .from(toolPolicies)
      .where(and(eq(toolPolicies.id, input.policyId), eq(toolPolicies.companyId, input.companyId)))
      .limit(1);
    if (!existing || existing.policyType !== "trust_rule") throw notFound("Tool trust rule not found");
    const now = new Date();
    const config = policyConfig(existing);
    const rule = trustRuleConfig(existing) ?? {};
    const [updated] = await db
      .update(toolPolicies)
      .set({
        enabled: false,
        config: {
          ...config,
          trustRule: {
            ...rule,
            revokedAt: rule.revokedAt ?? now.toISOString(),
            revokedByAgentId: input.actor?.agentId ?? null,
            revokedByUserId: input.actor?.userId ?? null,
            revocationReason: input.body.reason ?? null,
          },
        },
        updatedAt: now,
      })
      .where(eq(toolPolicies.id, existing.id))
      .returning();
    await db.insert(toolAccessAuditEvents).values({
      companyId: input.companyId,
      actorType: input.actor?.agentId ? "agent" : input.actor?.userId ? "user" : "system",
      actorId: input.actor?.agentId ?? input.actor?.userId ?? null,
      action: "tool_access.trust_rule_revoked",
      outcome: "success",
      reasonCode: "trust_rule_revoked",
      details: { policyId: existing.id, reason: input.body.reason ?? null },
    });
    await db.insert(toolCallEvents).values({
      companyId: input.companyId,
      eventType: "trust_rule_revoked",
      actorType: input.actor?.agentId ? "agent" : input.actor?.userId ? "user" : "system",
      actorId: input.actor?.agentId ?? input.actor?.userId ?? null,
      decision: "deny",
      matchedPolicyIds: [existing.id],
      reasonCode: "trust_rule_revoked",
      outcome: "success",
      metadata: { reason: input.body.reason ?? null },
    });
    return updated;
  }

  async function prefetchForListing(
    input: {
      companyId: string;
      actorType?: "agent" | "user" | "system" | "plugin";
      agentId?: string | null;
      connectionIds: readonly string[];
      applicationIds?: readonly string[];
    },
    cache: ToolAccessDecisionCache,
  ): Promise<void> {
    const cacheState = getDecisionCacheState(cache);
    const uniqueConnectionIds = [...new Set(input.connectionIds.filter(Boolean))];
    const missingConnectionIds: string[] = [];
    const knownConnections = new Map<string, { transport: string | null; agentAccessConfigured: boolean }>();
    const discoveredApplicationIds = new Set((input.applicationIds ?? []).filter(Boolean));

    for (const id of uniqueConnectionIds) {
      const key = `connection:${id}`;
      if (!cache.has(key)) {
        missingConnectionIds.push(id);
        continue;
      }
      const cachedRows = cacheState?.resolved.get(key) as Array<{
        companyId: string;
        applicationId: string | null;
        transport: string;
        agentAccessConfigured: boolean;
      }> | undefined;
      const row = cachedRows?.[0];
      if (row && row.companyId === input.companyId) {
        knownConnections.set(id, {
          transport: row.transport,
          agentAccessConfigured: Boolean(row.agentAccessConfigured),
        });
        if (row.applicationId) discoveredApplicationIds.add(row.applicationId);
      }
    }

    if (missingConnectionIds.length > 0) {
      const connectionsPromise = readCachedToolConnectionPoliciesByIds(db, missingConnectionIds);

      for (const id of missingConnectionIds) {
        const key = `connection:${id}`;
        const entryPromise = connectionsPromise.then((byId) => {
          const row = byId.get(id);
          const value = row
            ? [{
                companyId: row.companyId,
                applicationId: row.applicationId,
                enabled: row.enabled,
                status: row.status,
                transport: row.transport,
                agentAccessConfigured: row.agentAccessConfigured,
              }]
            : [];
          if (cacheState && cache.get(key) === entryPromise) {
            cacheState.resolved.set(key, value);
          }
          return value;
        });
        cache.set(key, entryPromise);
        entryPromise.catch(() => {
          if (cache.get(key) === entryPromise) cache.delete(key);
        });
      }

      const byId = await connectionsPromise;
      for (const [id, row] of byId.entries()) {
        if (row.companyId === input.companyId) {
          knownConnections.set(id, {
            transport: row.transport,
            agentAccessConfigured: Boolean(row.agentAccessConfigured),
          });
          if (row.applicationId) discoveredApplicationIds.add(row.applicationId);
        }
      }
    }

    const missingApplicationIds = [...discoveredApplicationIds].filter((id) => !cache.has(`application:${id}`));
    const boundaryAgentId = input.actorType === "agent" ? (input.agentId ?? null) : null;
    const missingBoundaryIds = input.actorType === "agent"
      ? uniqueConnectionIds.filter((id) => !cache.has(`connection-access-boundary:${input.companyId}:${boundaryAgentId ?? "none"}:${id}`))
      : [];

    const tasks: Array<Promise<unknown>> = [];
    if (missingApplicationIds.length > 0) {
      const appsPromise = readCachedToolApplicationsByIds(db, missingApplicationIds);

      for (const id of missingApplicationIds) {
        const key = `application:${id}`;
        const entryPromise = appsPromise.then((byId) => {
          const row = byId.get(id);
          const value = row
            ? [{
                companyId: row.companyId,
                applicationKey: row.applicationKey,
                status: row.status,
                type: row.type,
              }]
            : [];
          if (cacheState && cache.get(key) === entryPromise) {
            cacheState.resolved.set(key, value);
          }
          return value;
        });
        cache.set(key, entryPromise);
        entryPromise.catch(() => {
          if (cache.get(key) === entryPromise) cache.delete(key);
        });
      }
      tasks.push(appsPromise);
    }

    if (missingBoundaryIds.length > 0) {
      const boundariesPromise = readConnectionAccessBoundaries(db, {
        companyId: input.companyId,
        agentId: boundaryAgentId,
        connectionIds: missingBoundaryIds,
        ...(knownConnections.size > 0 ? { knownConnections } : {}),
      });
      for (const id of missingBoundaryIds) {
        const key = `connection-access-boundary:${input.companyId}:${boundaryAgentId ?? "none"}:${id}`;
        const entryPromise = boundariesPromise.then((boundaries) => {
          const value = boundaries.get(id) ?? null;
          if (cacheState && cache.get(key) === entryPromise) {
            cacheState.resolved.set(key, value);
          }
          return value;
        });
        cache.set(key, entryPromise);
        entryPromise.catch(() => {
          if (cache.get(key) === entryPromise) cache.delete(key);
        });
      }
      tasks.push(boundariesPromise);
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  async function prefetchEvaluationContext(
    input: {
      companyId: string;
      agentId: string | null;
      projectId: string | null;
      routineId: string | null;
      issueId: string | null;
      gatewayId: string | null;
      boundaryConnectionIds?: readonly string[];
      channelConnectionIds?: readonly string[];
    },
    cache: ToolAccessDecisionCache,
  ): Promise<void> {
    const cacheState = getDecisionCacheState(cache);
    const boundaryAgentId = input.agentId ?? null;
    const missingBoundaryIds = [...new Set((input.boundaryConnectionIds ?? []).filter(Boolean))]
      .filter((id) => !cache.has(`connection-access-boundary:${input.companyId}:${boundaryAgentId ?? "none"}:${id}`));
    const missingChannelConnectionIds = [...new Set((input.channelConnectionIds ?? []).filter(Boolean))]
      .filter((id) => !cache.has(`connection:${id}`));
    const loadChannelConnectionsAndApps = async () => {
      if (missingChannelConnectionIds.length === 0) return;
      const connectionsPromise = readCachedToolConnectionPoliciesByIds(db, missingChannelConnectionIds);
      for (const id of missingChannelConnectionIds) {
        const key = `connection:${id}`;
        const entryPromise = connectionsPromise.then((byId) => {
          const row = byId.get(id);
          const value = row
            ? [{
                companyId: row.companyId,
                applicationId: row.applicationId,
                enabled: row.enabled,
                status: row.status,
                transport: row.transport,
                agentAccessConfigured: row.agentAccessConfigured,
              }]
            : [];
          if (cacheState && cache.get(key) === entryPromise) {
            cacheState.resolved.set(key, value);
          }
          return value;
        });
        cache.set(key, entryPromise);
        entryPromise.catch(() => {
          if (cache.get(key) === entryPromise) cache.delete(key);
        });
      }
      const byId = await connectionsPromise;
      const appIds = new Set<string>();
      for (const row of byId.values()) {
        if (row.companyId === input.companyId && row.applicationId) {
          appIds.add(row.applicationId);
        }
      }
      const missingAppIds = [...appIds].filter((id) => !cache.has(`application:${id}`));
      if (missingAppIds.length === 0) return;
      const appsPromise = readCachedToolApplicationsByIds(db, missingAppIds);
      for (const id of missingAppIds) {
        const key = `application:${id}`;
        const entryPromise = appsPromise.then((appsById) => {
          const row = appsById.get(id);
          const value = row
            ? [{
                companyId: row.companyId,
                applicationKey: row.applicationKey,
                status: row.status,
                type: row.type,
              }]
            : [];
          if (cacheState && cache.get(key) === entryPromise) {
            cacheState.resolved.set(key, value);
          }
          return value;
        });
        cache.set(key, entryPromise);
        entryPromise.catch(() => {
          if (cache.get(key) === entryPromise) cache.delete(key);
        });
      }
      await appsPromise;
    };
    const loadBoundaries = () => {
      if (missingBoundaryIds.length === 0) return Promise.resolve();
      const boundariesPromise = readConnectionAccessBoundaries(db, {
        companyId: input.companyId,
        agentId: boundaryAgentId,
        connectionIds: missingBoundaryIds,
      });
      for (const id of missingBoundaryIds) {
        const key = `connection-access-boundary:${input.companyId}:${boundaryAgentId ?? "none"}:${id}`;
        const entryPromise = boundariesPromise.then((boundaries) => {
          const value = boundaries.get(id) ?? null;
          if (cacheState && cache.get(key) === entryPromise) {
            cacheState.resolved.set(key, value);
          }
          return value;
        });
        cache.set(key, entryPromise);
        entryPromise.catch(() => {
          if (cache.get(key) === entryPromise) cache.delete(key);
        });
      }
      return boundariesPromise;
    };
    const loadProfilesAndEntries = async () => {
      const bindingRows = await loadProfileBindingsWithProfiles(input, cache, cacheState);
      if (bindingRows.length === 0 || input.gatewayId) return;
      const matchingBindings: Array<typeof toolProfileBindings.$inferSelect> = [];
      const profilesById = new Map<string, typeof toolProfiles.$inferSelect>();
      for (let i = 0; i < bindingRows.length; i += 1) {
        const row = bindingRows[i]!;
        matchingBindings.push(row.binding);
        if (!profilesById.has(row.profile.id)) {
          profilesById.set(row.profile.id, row.profile);
        }
      }
      const batchBindings = effectiveToolProfileBindings(
        matchingBindings,
        Array.from(profilesById.values()),
        null,
        { includeAdditiveAppProfiles: true },
      );
      const batchActiveProfileIds: string[] = [];
      for (const id of profileIdsInBindingOrder(batchBindings)) {
        const profile = profilesById.get(id);
        if (profile && profile.status === "active") batchActiveProfileIds.push(profile.id);
      }
      if (batchActiveProfileIds.length === 0) return;
      const allEntriesKey = `all-profile-entries:${input.companyId}:${sortedIdKey(batchActiveProfileIds)}`;
      if (cacheState?.resolved.has(allEntriesKey) || cache.has(allEntriesKey)) return;
      await cachedRead(cache, cacheState, allEntriesKey, async () => {
        const rows = await readCachedToolProfileEntriesByProfileIds(
          db,
          input.companyId,
          batchActiveProfileIds,
        );
        return indexProfileEntriesByProfile(rows);
      });
    };
    await Promise.all([
      loadBoundaries(),
      loadChannelConnectionsAndApps(),
      loadProfilesAndEntries(),
      loadEnabledPoliciesForCompany(input.companyId, cache, cacheState),
    ]);
  }

  return {
    decide,
    prefetchForListing,
    prefetchEvaluationContext,
    admitInvocation,
    writeAudit,
    recordInvocation,
    findInvocationByKey,
    summarizeAndRedact,
    listPolicies,
    reorderPolicies,
    createPolicy,
    duplicatePolicy,
    updatePolicy,
    deletePolicy,
    createTrustRuleFromActionRequest,
    listTrustRules,
    revokeTrustRule,
    ensureNoDuplicatePolicyNameError: (error: unknown) => {
      if (isUniqueViolation(error, TOOL_POLICY_COMPANY_NAME_UNIQUE)) {
        throw conflict("A tool policy with that name already exists");
      }
      throw error;
    },
  };
}
