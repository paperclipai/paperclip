import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { AiConnectionBinding, ConnectionInstructionsSnapshot } from "@paperclipai/shared";
import type { agentIdentityService } from "../agent-identity.js";
import type { agentObservabilityLaunch } from "../agent-observability-launch.js";
import type { companySkillService } from "../company-skills.js";
import type { resolveManagedGitHubIdentitySelection } from "../git-credentials.js";
import type { resolveExecutionRunAdapterConfig } from "./run-preparation.js";
import type { buildExecutionWorkspaceConfigSnapshot } from "./workspaces.js";

type ManagedGitHubIdentitySelection = Awaited<ReturnType<typeof resolveManagedGitHubIdentitySelection>>;
type ResolvedAgentIdentity = Awaited<ReturnType<ReturnType<typeof agentIdentityService>["ensureAgentIdentity"]>>;
type CompanySkillRuntimeEntry = Awaited<ReturnType<ReturnType<typeof companySkillService>["listRuntimeSkillEntries"]>>[number];
type AgentObservabilityLaunchConfig = ReturnType<typeof agentObservabilityLaunch>;
type ExecutionWorkspaceConfigSnapshot = ReturnType<typeof buildExecutionWorkspaceConfigSnapshot>;
type ExecutionSecretManifest = Awaited<ReturnType<typeof resolveExecutionRunAdapterConfig>>["secretManifest"];

export const DEFAULT_WARM_TURN_PREPARE_CACHE_TTL_MS = 10 * 60_000;
export const DEFAULT_WARM_TURN_PREPARE_CACHE_MAX_ENTRIES = 512;

export interface WarmTurnPrepareCacheKey {
  companyId: string;
  agentId: string;
  issueId: string;
  executionWorkspaceId: string | null;
}

export interface WarmTurnPrepareRevisionFingerprint {
  agentConfigDigest: string;
  agentConfigRev: string;
  skillsRev: string;
  skillPoliciesRev: string;
  skillSourcesRev: string;
  projectAccessRev: string;
  secretsRev: string;
  toolConnectionsRev: string;
  connectionGrantsRev: string;
  connectionGrantAccessRev: string;
  toolProfileBindingsRev: string;
  toolAuthPoliciesRev: string;
  toolMcpSkillsRev: string;
  companyMembershipsRev: string;
  chatEndpointsRev: string;
  instructionHeadRev: string;
  instanceSettingsRev: string;
  workspaceRev: string;
  issueConfigRev: string;
  observabilityRev: string;
  mcpAppViewsRev: string;
  environmentRev: string;
  pluginSettingsRev: string;
}

export interface WarmTurnExecutionConfigurationSnapshot {
  mergedConfig: Record<string, unknown>;
  configSnapshot: ExecutionWorkspaceConfigSnapshot;
  runScopedMentionedSkillKeys: string[];
  githubSelection: ManagedGitHubIdentitySelection;
  useHostGitHub: boolean;
  resolvedConfig: Record<string, unknown>;
  configuredTaskEnvironment: Record<string, string>;
  secretKeys: string[];
  secretManifest: ExecutionSecretManifest;
  runtimeSkillEntries: CompanySkillRuntimeEntry[];
  runtimeConfig: Record<string, unknown>;
  agentIdentity: ResolvedAgentIdentity | undefined;
  observability: AgentObservabilityLaunchConfig | undefined;
  connectionInstructions: ConnectionInstructionsSnapshot | null;
  connectorSkillInstructions: string | null;
  mcpAppContext: unknown;
  skillSnapshotPatch: Record<string, unknown> | null;
  shadowedSkills: Array<{ key: string; shadowedBy: string }>;
  identityRedactorValues: string[];
  hasAiBinding: boolean;
}

interface CacheEntry {
  key: string;
  inputDigest: string;
  fingerprint: WarmTurnPrepareRevisionFingerprint;
  snapshot: WarmTurnExecutionConfigurationSnapshot;
  cachedAtMs: number;
}

export function formatWarmTurnPrepareCacheKey(key: WarmTurnPrepareCacheKey): string {
  return `${key.companyId}:${key.agentId}:${key.issueId}:${key.executionWorkspaceId ?? "none"}`;
}

export function computeWarmTurnPrepareInputDigest(input: {
  responsibleUserId: string | null;
  selectedEnvironmentId: string | null;
  selectedEnvironmentForConfig: unknown;
  aiBinding: AiConnectionBinding | undefined;
  sourceWorkspaceConfig: Record<string, unknown>;
  trustPreset: unknown;
  useIsolatedTaskDirectory: boolean;
  explicitTaskDirectory: boolean;
  requestedExecutionWorkspaceMode: string;
  projectEnv: unknown;
}): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

export function fingerprintsEqual(
  a: WarmTurnPrepareRevisionFingerprint,
  b: WarmTurnPrepareRevisionFingerprint,
): boolean {
  return (
    a.agentConfigDigest === b.agentConfigDigest &&
    a.agentConfigRev === b.agentConfigRev &&
    a.skillsRev === b.skillsRev &&
    a.skillPoliciesRev === b.skillPoliciesRev &&
    a.skillSourcesRev === b.skillSourcesRev &&
    a.projectAccessRev === b.projectAccessRev &&
    a.secretsRev === b.secretsRev &&
    a.toolConnectionsRev === b.toolConnectionsRev &&
    a.connectionGrantsRev === b.connectionGrantsRev &&
    a.connectionGrantAccessRev === b.connectionGrantAccessRev &&
    a.toolProfileBindingsRev === b.toolProfileBindingsRev &&
    a.toolAuthPoliciesRev === b.toolAuthPoliciesRev &&
    a.toolMcpSkillsRev === b.toolMcpSkillsRev &&
    a.companyMembershipsRev === b.companyMembershipsRev &&
    a.chatEndpointsRev === b.chatEndpointsRev &&
    a.instructionHeadRev === b.instructionHeadRev &&
    a.instanceSettingsRev === b.instanceSettingsRev &&
    a.workspaceRev === b.workspaceRev &&
    a.issueConfigRev === b.issueConfigRev &&
    a.observabilityRev === b.observabilityRev &&
    a.mcpAppViewsRev === b.mcpAppViewsRev &&
    a.environmentRev === b.environmentRev &&
    a.pluginSettingsRev === b.pluginSettingsRev
  );
}

export async function readWarmTurnPrepareRevisionFingerprint(
  db: Db,
  params: {
    companyId: string;
    agentId: string;
    issueId: string;
    executionWorkspaceId: string | null;
    selectedEnvironmentId?: string | null;
    wakeCommentIds?: readonly string[];
  },
): Promise<{ fingerprint: WarmTurnPrepareRevisionFingerprint; wakeCommentSkillMentions: number } | null> {
  try {
    const wakeCommentIds = (params.wakeCommentIds ?? []).filter(
      (id) => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id),
    );
    const wakeMentionsExpr = wakeCommentIds.length > 0
      ? sql`(SELECT count(*)::int FROM issue_comments WHERE company_id = ${params.companyId}::uuid AND issue_id = ${params.issueId}::uuid AND id IN (${sql.join(wakeCommentIds.map((id) => sql`${id}::uuid`), sql`, `)}) AND body LIKE '%skill://%')`
      : sql`0::int`;
    const workspaceExpr = params.executionWorkspaceId
      ? sql`(SELECT coalesce(updated_at::text, '') || ':' || coalesce(status, '') FROM execution_workspaces WHERE id = ${params.executionWorkspaceId}::uuid AND company_id = ${params.companyId}::uuid)`
      : sql`''::text`;
    const environmentExpr = params.selectedEnvironmentId && /^[0-9a-f-]{36}$/i.test(params.selectedEnvironmentId)
      ? sql`(SELECT coalesce(status, '') || ':' || coalesce(updated_at::text, '') FROM environments WHERE id = ${params.selectedEnvironmentId}::uuid)`
      : sql`''::text`;

    const rows = await db.execute<Record<string, unknown>>(sql`
      SELECT
        (SELECT status FROM agents WHERE id = ${params.agentId}::uuid AND company_id = ${params.companyId}::uuid) AS agent_status,
        (SELECT md5(coalesce(name, '') || ':' || coalesce(role, '') || ':' || coalesce(title, '') || ':' || coalesce(adapter_type, '') || ':' || coalesce(adapter_config::text, '') || ':' || coalesce(runtime_config::text, '') || ':' || coalesce(default_environment_id::text, '') || ':' || coalesce(permissions::text, '') || ':' || coalesce(metadata::text, '') || ':' || coalesce(lifecycle_state, '') || ':' || coalesce(lifecycle_holds::text, '')) FROM agents WHERE id = ${params.agentId}::uuid AND company_id = ${params.companyId}::uuid) AS agent_config_digest,
        (SELECT coalesce(max(created_at)::text, '') || ':' || count(*)::text FROM agent_config_revisions WHERE agent_id = ${params.agentId}::uuid AND company_id = ${params.companyId}::uuid) AS agent_config_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM company_skills WHERE company_id = ${params.companyId}::uuid) AS skills_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM company_skill_policies WHERE company_id = ${params.companyId}::uuid) AS skill_policies_rev,
        (SELECT coalesce(md5(string_agg(id::text || ':' || access_scope || ':' || enabled::text || ':' || revision::text || ':' || coalesce(removed_at::text, ''), ',' ORDER BY id)), '') || ':' || count(*)::text FROM company_skill_sources WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(id::text || ':' || project_id::text || ':' || coalesce(source_id::text, '') || ':' || active::text, ',' ORDER BY id)), '') || ':' || count(*)::text FROM project_skill_sources WHERE company_id = ${params.companyId}::uuid) AS skill_sources_rev,
        (SELECT coalesce(md5(string_agg(project_id::text || ':' || subject_type || ':' || subject_id, ',' ORDER BY project_id, subject_type, subject_id)), '') || ':' || count(*)::text FROM project_access_members WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(id::text || ':' || visibility || ':' || coalesce(privacy_owner_user_id, '') || ':' || coalesce(personal_owner_user_id, ''), ',' ORDER BY id)), '') || ':' || count(*)::text FROM projects WHERE company_id = ${params.companyId}::uuid) AS project_access_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text || ':' || coalesce(max(latest_version)::text, '0') FROM company_secrets WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM user_secret_definitions WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM company_secret_bindings WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM user_secret_declarations WHERE company_id = ${params.companyId}::uuid) AS secrets_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_connections WHERE company_id = ${params.companyId}::uuid) AS tool_connections_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM connection_grants WHERE company_id = ${params.companyId}::uuid) AS connection_grants_rev,
        (SELECT coalesce(md5(string_agg(grant_id::text || ':' || subject_type || ':' || subject_id, ',' ORDER BY id)), '') || ':' || count(*)::text FROM connection_grant_members WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(grant_id::text || ':' || agent_id::text, ',' ORDER BY id)), '') || ':' || count(*)::text FROM connection_grant_delegations WHERE company_id = ${params.companyId}::uuid) AS connection_grant_access_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_profile_bindings WHERE company_id = ${params.companyId}::uuid) AS tool_profile_bindings_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_policies WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_profiles WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_profile_entries WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(connection_id::text || ':' || target_type || ':' || target_id, ',' ORDER BY id)), '') || ':' || count(*)::text FROM tool_connection_installs WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_catalog_entries WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_mcp_gateways WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_applications WHERE company_id = ${params.companyId}::uuid) AS tool_auth_policies_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_mcp_skills WHERE company_id = ${params.companyId}::uuid) AS tool_mcp_skills_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text || ':' || coalesce(md5(string_agg(principal_type || ':' || principal_id || ':' || status || ':' || coalesce(membership_role, ''), ',' ORDER BY id)), '') FROM company_memberships WHERE company_id = ${params.companyId}::uuid) AS company_memberships_rev,
        (SELECT coalesce(md5(string_agg(id::text || ':' || connection_id::text || ':' || provider || ':' || status || ':' || assigned_agent_id::text || ':' || coalesce(sponsor_user_id, '') || ':' || publication_mode || ':' || external_execution_policy || ':' || communication_instructions || ':' || coalesce(execution_defaults::text, ''), ',' ORDER BY id)), '') || ':' || count(*)::text FROM chat_endpoints WHERE company_id = ${params.companyId}::uuid) AS chat_endpoints_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || coalesce(max(revision_id::text), '') || ':' || count(*)::text FROM agent_instruction_heads WHERE agent_id = ${params.agentId}::uuid AND company_id = ${params.companyId}::uuid) AS instruction_head_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM instance_settings) AS instance_settings_rev,
        ${workspaceExpr} AS workspace_rev,
        (SELECT coalesce(project_id::text, '') || ':' || coalesce(execution_workspace_id::text, '') || ':' || coalesce(work_mode, '') || ':' || coalesce(assignee_agent_id::text, '') || ':' || coalesce(md5(coalesce(description, '')), '') || ':' || coalesce(md5(coalesce(assignee_adapter_overrides::text, '')), '') FROM issues WHERE id = ${params.issueId}::uuid AND company_id = ${params.companyId}::uuid) AS issue_config_rev,
        (SELECT coalesce(revision::text, '') || ':' || coalesce(enabled::text, '') || ':' || coalesce(updated_at::text, '') FROM company_observability WHERE company_id = ${params.companyId}::uuid) AS observability_rev,
        (SELECT count(*)::text || ':' || coalesce(max(model_context_updated_at)::text, '') FROM tool_mcp_app_views WHERE company_id = ${params.companyId}::uuid AND issue_id = ${params.issueId}::uuid) AS mcp_app_views_rev,
        ${environmentExpr} AS environment_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM plugin_company_settings WHERE company_id = ${params.companyId}::uuid) AS plugin_settings_rev,
        ${wakeMentionsExpr} AS wake_comment_skill_mentions
    `);
    const row = Array.isArray(rows) ? rows[0] : (rows as { rows?: Record<string, unknown>[] })?.rows?.[0];
    if (!row) return null;
    const agentStatus = typeof row.agent_status === "string" ? row.agent_status : null;
    if (!agentStatus || agentStatus === "paused" || agentStatus === "terminated") return null;
    if (row.agent_config_digest == null || row.issue_config_rev == null) return null;
    const fingerprint: WarmTurnPrepareRevisionFingerprint = {
      agentConfigDigest: asString(row.agent_config_digest),
      agentConfigRev: asString(row.agent_config_rev),
      skillsRev: asString(row.skills_rev),
      skillPoliciesRev: asString(row.skill_policies_rev),
      skillSourcesRev: asString(row.skill_sources_rev),
      projectAccessRev: asString(row.project_access_rev),
      secretsRev: asString(row.secrets_rev),
      toolConnectionsRev: asString(row.tool_connections_rev),
      connectionGrantsRev: asString(row.connection_grants_rev),
      connectionGrantAccessRev: asString(row.connection_grant_access_rev),
      toolProfileBindingsRev: asString(row.tool_profile_bindings_rev),
      toolAuthPoliciesRev: asString(row.tool_auth_policies_rev),
      toolMcpSkillsRev: asString(row.tool_mcp_skills_rev),
      companyMembershipsRev: asString(row.company_memberships_rev),
      chatEndpointsRev: asString(row.chat_endpoints_rev),
      instructionHeadRev: asString(row.instruction_head_rev),
      instanceSettingsRev: asString(row.instance_settings_rev),
      workspaceRev: asString(row.workspace_rev),
      issueConfigRev: asString(row.issue_config_rev),
      observabilityRev: asString(row.observability_rev),
      mcpAppViewsRev: asString(row.mcp_app_views_rev),
      environmentRev: asString(row.environment_rev),
      pluginSettingsRev: asString(row.plugin_settings_rev),
    };
    const wakeCommentSkillMentions = Number(row.wake_comment_skill_mentions ?? 0);
    return {
      fingerprint,
      wakeCommentSkillMentions: Number.isFinite(wakeCommentSkillMentions) ? wakeCommentSkillMentions : 1,
    };
  } catch {
    return null;
  }
}

export function cloneWarmTurnExecutionConfigurationSnapshot(
  snapshot: WarmTurnExecutionConfigurationSnapshot,
): WarmTurnExecutionConfigurationSnapshot {
  return {
    ...snapshot,
    mergedConfig: structuredClone(snapshot.mergedConfig),
    configSnapshot: structuredClone(snapshot.configSnapshot),
    runScopedMentionedSkillKeys: [...snapshot.runScopedMentionedSkillKeys],
    githubSelection: structuredClone(snapshot.githubSelection),
    resolvedConfig: structuredClone(snapshot.resolvedConfig),
    configuredTaskEnvironment: { ...snapshot.configuredTaskEnvironment },
    secretKeys: [...snapshot.secretKeys],
    secretManifest: structuredClone(snapshot.secretManifest),
    runtimeSkillEntries: structuredClone(snapshot.runtimeSkillEntries),
    runtimeConfig: structuredClone(snapshot.runtimeConfig),
    agentIdentity: snapshot.agentIdentity ? { ...snapshot.agentIdentity } : undefined,
    observability: snapshot.observability ? structuredClone(snapshot.observability) : undefined,
    connectionInstructions: snapshot.connectionInstructions ? { ...snapshot.connectionInstructions } : null,
    mcpAppContext: structuredClone(snapshot.mcpAppContext),
    skillSnapshotPatch: snapshot.skillSnapshotPatch ? structuredClone(snapshot.skillSnapshotPatch) : null,
    shadowedSkills: snapshot.shadowedSkills.map((entry) => ({ ...entry })),
    identityRedactorValues: [...snapshot.identityRedactorValues],
  };
}

export class WarmTurnPrepareCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options?: { ttlMs?: number; maxEntries?: number; now?: () => number }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_WARM_TURN_PREPARE_CACHE_TTL_MS;
    this.maxEntries = options?.maxEntries ?? DEFAULT_WARM_TURN_PREPARE_CACHE_MAX_ENTRIES;
    this.now = options?.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  has(key: WarmTurnPrepareCacheKey): boolean {
    return this.entries.has(formatWarmTurnPrepareCacheKey(key));
  }

  set(
    key: WarmTurnPrepareCacheKey,
    inputDigest: string,
    fingerprint: WarmTurnPrepareRevisionFingerprint,
    snapshot: WarmTurnExecutionConfigurationSnapshot,
  ): void {
    const formatted = formatWarmTurnPrepareCacheKey(key);
    this.entries.delete(formatted);
    if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(formatted, {
      key: formatted,
      inputDigest,
      fingerprint: { ...fingerprint },
      snapshot: cloneWarmTurnExecutionConfigurationSnapshot(snapshot),
      cachedAtMs: this.now(),
    });
  }

  async getValidated(
    db: Db,
    key: WarmTurnPrepareCacheKey,
    inputDigest: string,
    wakeCommentIds?: readonly string[],
    selectedEnvironmentId?: string | null,
  ): Promise<WarmTurnExecutionConfigurationSnapshot | null> {
    const formatted = formatWarmTurnPrepareCacheKey(key);
    const entry = this.entries.get(formatted);
    if (!entry) return null;
    if (this.now() - entry.cachedAtMs > this.ttlMs) {
      this.entries.delete(formatted);
      return null;
    }
    if (entry.inputDigest !== inputDigest) {
      this.entries.delete(formatted);
      return null;
    }
    const validation = await readWarmTurnPrepareRevisionFingerprint(db, {
      ...key,
      selectedEnvironmentId,
      wakeCommentIds,
    });
    if (
      !validation ||
      validation.wakeCommentSkillMentions > 0 ||
      !fingerprintsEqual(entry.fingerprint, validation.fingerprint)
    ) {
      this.entries.delete(formatted);
      return null;
    }
    this.entries.delete(formatted);
    this.entries.set(formatted, entry);
    return cloneWarmTurnExecutionConfigurationSnapshot(entry.snapshot);
  }

  invalidate(key: WarmTurnPrepareCacheKey): void {
    this.entries.delete(formatWarmTurnPrepareCacheKey(key));
  }

  invalidateCompany(companyId: string): void {
    const prefix = `${companyId}:`;
    for (const k of this.entries.keys()) {
      if (k.startsWith(prefix)) this.entries.delete(k);
    }
  }

  invalidateAgent(companyId: string, agentId: string): void {
    const prefix = `${companyId}:${agentId}:`;
    for (const k of this.entries.keys()) {
      if (k.startsWith(prefix)) this.entries.delete(k);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

export const defaultWarmTurnPrepareCache = new WarmTurnPrepareCache();

export function isWarmTurnPrepareCacheEligible(input: {
  issueId: string | null;
  context: Record<string, unknown>;
  hasStoredSkillVersions?: boolean;
  agentStatus: string;
  trustPresetKind?: string;
  pinnedSkillTest: unknown;
  persistedNativeExecutionInput: unknown;
  adoptingLiveRunner?: boolean;
  acceptedPlanContinuationWake: boolean;
  routineId: string | null;
  usesCloudTrialInference: boolean;
}): boolean {
  if (!input.issueId) return false;
  if (input.agentStatus === "paused" || input.agentStatus === "terminated") return false;
  if (input.trustPresetKind && input.trustPresetKind !== "standard") return false;
  if (input.context.forceFreshSession === true) return false;
  if (input.context.refreshTools === true || input.context.paperclipRefreshTools === true) return false;
  if (input.hasStoredSkillVersions === true || Object.prototype.hasOwnProperty.call(input.context, "skillVersions")) return false;
  if (input.pinnedSkillTest) return false;
  if (input.persistedNativeExecutionInput || input.adoptingLiveRunner) return false;
  if (input.acceptedPlanContinuationWake) return false;
  if (input.routineId) return false;
  if (input.usesCloudTrialInference) return false;
  return true;
}
