import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { AgentObservabilityUnavailableReason, AiConnectionBinding, ConnectionInstructionsSnapshot } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import type { agentIdentityService } from "../agent-identity.js";
import type { agentObservabilityLaunch } from "../agent-observability-launch.js";
import type { companySkillService } from "../company-skills.js";
import type { resolveManagedGitHubIdentitySelection } from "../git-credentials.js";
import { VOLATILE_GITHUB_TENANT_KEYS, VOLATILE_OAUTH_TENANT_KEYS } from "../tool-approval-target.js";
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
  issueConfigRev: string;
  observabilityRev: string;
  mcpAppViewsRev: string;
  environmentRev: string;
  pluginSettingsRev: string;
}

export type WarmTurnObservabilityCacheMode = "disabled" | "enabled" | "unavailable_deterministic";

export type WarmTurnObservabilityCacheState =
  | { mode: "disabled"; observability: AgentObservabilityLaunchConfig | undefined }
  | { mode: "enabled" }
  | {
      mode: "unavailable_deterministic";
      reason: AgentObservabilityUnavailableReason;
      revision: string | null;
    };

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
  observabilityCache: WarmTurnObservabilityCacheState;
  connectionInstructions: ConnectionInstructionsSnapshot | null;
  connectorSkillInstructions: string | null;
  mcpAppContext: unknown;
  skillSnapshotPatch: Record<string, unknown> | null;
  resolvedSkillVersions?: Record<string, string | null> | null;
  shadowedSkills: Array<{ key: string; shadowedBy: string }>;
  identityRedactorValues: string[];
  hasAiBinding: boolean;
}

export interface WarmTurnHeavyTableWatermarks {
  toolConnections: string;
  connectionGrants: string;
  companySecrets: string;
}

interface CacheEntry {
  key: string;
  inputDigest: string;
  fingerprint: WarmTurnPrepareRevisionFingerprint;
  watermarks?: WarmTurnHeavyTableWatermarks;
  snapshot: WarmTurnExecutionConfigurationSnapshot;
  cachedAtMs: number;
}

export function formatWarmTurnPrepareCacheKey(key: WarmTurnPrepareCacheKey): string {
  return `${key.companyId}:${key.agentId}:${key.issueId}`;
}

function normalizeEnvironmentForDigest(env: unknown): unknown {
  if (!env || typeof env !== "object") return env ?? null;
  const record = env as Record<string, unknown>;
  return {
    id: record.id ?? null,
    driver: record.driver ?? null,
    status: record.status ?? null,
    config: record.config ?? null,
    envVars: record.envVars ?? null,
    metadata: record.metadata ?? null,
  };
}

export function canonicalSkillVersionsKey(versions: Record<string, string | null> | null | undefined): string {
  if (!versions) return "";
  const sorted = Object.entries(versions).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(sorted);
}

function canonicalShadowedSkillsKey(shadowed: ReadonlyArray<{ key: string; shadowedBy: string }> | undefined): string {
  if (!shadowed || shadowed.length === 0) return "";
  const sorted = [...shadowed].sort((a, b) => `${a.key}:${a.shadowedBy}`.localeCompare(`${b.key}:${b.shadowedBy}`));
  return JSON.stringify(sorted);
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
  return createHash("sha256").update(JSON.stringify({
    ...input,
    selectedEnvironmentForConfig: normalizeEnvironmentForDigest(input.selectedEnvironmentForConfig),
  })).digest("hex");
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

const FINGERPRINT_KEYS: ReadonlyArray<keyof WarmTurnPrepareRevisionFingerprint> = [
  "agentConfigDigest",
  "agentConfigRev",
  "skillsRev",
  "skillPoliciesRev",
  "skillSourcesRev",
  "projectAccessRev",
  "secretsRev",
  "toolConnectionsRev",
  "connectionGrantsRev",
  "connectionGrantAccessRev",
  "toolProfileBindingsRev",
  "toolAuthPoliciesRev",
  "toolMcpSkillsRev",
  "companyMembershipsRev",
  "chatEndpointsRev",
  "instructionHeadRev",
  "instanceSettingsRev",
  "issueConfigRev",
  "observabilityRev",
  "mcpAppViewsRev",
  "environmentRev",
  "pluginSettingsRev",
];

export function diffFingerprints(
  a: WarmTurnPrepareRevisionFingerprint,
  b: WarmTurnPrepareRevisionFingerprint,
): string[] {
  const changed: string[] = [];
  for (const key of FINGERPRINT_KEYS) {
    if (a[key] !== b[key]) changed.push(key);
  }
  return changed;
}

export function fingerprintsEqual(
  a: WarmTurnPrepareRevisionFingerprint,
  b: WarmTurnPrepareRevisionFingerprint,
): boolean {
  return diffFingerprints(a, b).length === 0;
}

export type WarmTurnFingerprintReadResult =
  | {
      ok: true;
      fingerprint: WarmTurnPrepareRevisionFingerprint;
      watermarks: WarmTurnHeavyTableWatermarks;
      wakeCommentSkillMentions: number;
    }
  | { ok: false; reason: "empty_row" | "agent_inactive" | "missing_agent_or_issue" | "sql_error"; errorMessage?: string; errorCode?: string };

const DIGEST_WATERMARK_SEP = "\x1f";

function splitDigestAndWatermark(raw: unknown): { digest: string; watermark: string } {
  const text = asString(raw);
  const idx = text.indexOf(DIGEST_WATERMARK_SEP);
  if (idx < 0) return { digest: text, watermark: "" };
  return { digest: text.slice(0, idx), watermark: text.slice(idx + 1) };
}

function splitSecretsHead(secretsRev: string): string {
  const idx = secretsRev.indexOf("|");
  return idx < 0 ? secretsRev : secretsRev.slice(0, idx);
}

function buildRowWatermarkExpr(alias?: string) {
  const prefix = alias ? `${alias}.` : "";
  const idCol = sql.raw(`${prefix}id`);
  const updatedAtCol = sql.raw(`${prefix}updated_at`);
  const xminCol = sql.raw(`${prefix}xmin`);
  const ctidCol = sql.raw(`${prefix}ctid`);
  return sql`count(*)::text || ':' || coalesce(max(${updatedAtCol})::text, '') || ':' || coalesce(sum(${xminCol}::text::bigint)::text, '0') || ':' || coalesce(sum(hashtext(${idCol}::text || ':' || ${ctidCol}::text)::bigint)::text, '0')`;
}

function buildHeavyDigestExpressions(companyId: string, agentId: string) {
  const volatileOAuthKeysSql = sql.join(
    VOLATILE_OAUTH_TENANT_KEYS.filter((key) => key !== "scopeSource").map((key) => sql`${key}`),
    sql`, `,
  );
  const volatileGithubKeysSql = sql.join(VOLATILE_GITHUB_TENANT_KEYS.map((key) => sql`${key}`), sql`, `);
  const normalizedOAuthTenantExpr = sql`CASE WHEN jsonb_typeof(cg.provider_tenant->'oauth') = 'object' THEN jsonb_set(jsonb_set((cg.provider_tenant->'oauth') - ARRAY[${volatileOAuthKeysSql}], '{scopes}', CASE WHEN jsonb_typeof(cg.provider_tenant->'oauth'->'scopes') = 'array' THEN (SELECT coalesce(jsonb_agg(DISTINCT elem ORDER BY elem), '[]'::jsonb) FROM jsonb_array_elements(cg.provider_tenant->'oauth'->'scopes') elem) ELSE coalesce(cg.provider_tenant->'oauth'->'scopes', 'null'::jsonb) END, false), '{requestedScopes}', CASE WHEN jsonb_typeof(cg.provider_tenant->'oauth'->'requestedScopes') = 'array' THEN (SELECT coalesce(jsonb_agg(DISTINCT elem ORDER BY elem), '[]'::jsonb) FROM jsonb_array_elements(cg.provider_tenant->'oauth'->'requestedScopes') elem) ELSE coalesce(cg.provider_tenant->'oauth'->'requestedScopes', 'null'::jsonb) END, false) ELSE coalesce(cg.provider_tenant->'oauth', 'null'::jsonb) END`;
  const normalizedGithubTenantExpr = sql`CASE WHEN jsonb_typeof(cg.provider_tenant->'github') = 'object' THEN (cg.provider_tenant->'github') - ARRAY[${volatileGithubKeysSql}] ELSE coalesce(cg.provider_tenant->'github', 'null'::jsonb) END`;
  const companySecretsDigestExpr = sql`coalesce(md5(string_agg(id::text || ':' || status || ':' || ai_session_epoch::text || ':' || coalesce(deleted_at::text, '') || ':' || coalesce(external_ref, '') || ':' || coalesce(key, ''), ',' ORDER BY id)), '') || ':' || count(*)::text`;
  const toolConnectionsDigestExpr = sql`coalesce(md5(string_agg(id::text || ':' || application_id::text || ':' || name || ':' || uid || ':' || connection_kind || ':' || connection_purpose || ':' || ownership || ':' || transport || ':' || auth_kind || ':' || credential_source || ':' || credential_policy || ':' || status || ':' || health_status || ':' || enabled::text || ':' || coalesce(agent_instructions::text, '') || ':' || coalesce(config::text, '') || ':' || coalesce(transport_config::text, '') || ':' || coalesce(credential_refs::text, '') || ':' || coalesce(credential_secret_refs::text, '') || ':' || coalesce(external_credential::text, '') || ':' || coalesce(credential_destinations::text, ''), ',' ORDER BY id)), '') || ':' || count(*)::text`;
  const connectionGrantsDigestExpr = sql`coalesce(md5(string_agg(cg.id::text || ':' || cg.connection_id::text || ':' || cg.kind || ':' || coalesce(cg.subject_user_id, '') || ':' || coalesce(cg.subject_agent_id::text, '') || ':' || cg.status || ':' || cg.is_default::text || ':' || coalesce(cg.revoked_at::text, '') || ':' || coalesce(cg.credential_secret_refs::text, '') || ':' || coalesce(cg.external_credential::text, '') || ':' || coalesce(jsonb_set(jsonb_set(coalesce(cg.provider_tenant, '{}'::jsonb), '{oauth}', ${normalizedOAuthTenantExpr}, false), '{github}', ${normalizedGithubTenantExpr}, false)::text, ''), ',' ORDER BY cg.id)), '') || ':' || count(*)::text`;
  const companySecretsWhere = sql`company_id = ${companyId}::uuid AND system_purpose IS NULL AND (owner_agent_id IS NULL OR owner_agent_id = ${agentId}::uuid)`;
  const connectionGrantsWhere = sql`cg.company_id = ${companyId}::uuid AND (cg.kind != 'agent' OR cg.subject_agent_id = ${agentId}::uuid OR EXISTS (SELECT 1 FROM agent_delegated_grants adg WHERE adg.grant_id = cg.id))`;
  return {
    companySecretsDigestExpr,
    toolConnectionsDigestExpr,
    connectionGrantsDigestExpr,
    companySecretsWhere,
    connectionGrantsWhere,
  };
}

export async function readWarmTurnPrepareRevisionFingerprintDetailed(
  db: Db,
  params: {
    companyId: string;
    agentId: string;
    issueId: string;
    selectedEnvironmentId?: string | null;
    wakeCommentIds?: readonly string[];
    prior?: {
      fingerprint: WarmTurnPrepareRevisionFingerprint;
      watermarks: WarmTurnHeavyTableWatermarks;
    };
  },
): Promise<WarmTurnFingerprintReadResult> {
  try {
    const wakeCommentIds = (params.wakeCommentIds ?? []).filter(
      (id) => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id),
    );
    const wakeMentionsExpr = wakeCommentIds.length > 0
      ? sql`(SELECT count(*)::int FROM issue_comments WHERE company_id = ${params.companyId}::uuid AND issue_id = ${params.issueId}::uuid AND id IN (${sql.join(wakeCommentIds.map((id) => sql`${id}::uuid`), sql`, `)}) AND body LIKE '%skill://%')`
      : sql`0::int`;
    const environmentExpr = params.selectedEnvironmentId && /^[0-9a-f-]{36}$/i.test(params.selectedEnvironmentId)
      ? sql`(SELECT coalesce(status, '') || ':' || coalesce(driver, '') || ':' || md5(coalesce(config::text, '') || ':' || coalesce(env_vars::text, '') || ':' || coalesce(metadata::text, '')) FROM environments WHERE id = ${params.selectedEnvironmentId}::uuid)`
      : sql`''::text`;
    const bindingAppliesToAgent = sql`(target_type != 'agent' OR target_id = ${params.agentId}::text)`;
    const heavy = buildHeavyDigestExpressions(params.companyId, params.agentId);
    const useWatermarkFastPath = Boolean(params.prior);
    const companySecretsSelectExpr = useWatermarkFastPath
      ? sql`(SELECT ${buildRowWatermarkExpr()} FROM company_secrets WHERE ${heavy.companySecretsWhere}) AS company_secrets_wm`
      : sql`(SELECT (${heavy.companySecretsDigestExpr}) || chr(31) || (${buildRowWatermarkExpr()}) FROM company_secrets WHERE ${heavy.companySecretsWhere}) AS company_secrets_pair`;
    const toolConnectionsSelectExpr = useWatermarkFastPath
      ? sql`(SELECT ${buildRowWatermarkExpr()} FROM tool_connections WHERE company_id = ${params.companyId}::uuid) AS tool_connections_wm`
      : sql`(SELECT (${heavy.toolConnectionsDigestExpr}) || chr(31) || (${buildRowWatermarkExpr()}) FROM tool_connections WHERE company_id = ${params.companyId}::uuid) AS tool_connections_pair`;
    const connectionGrantsSelectExpr = useWatermarkFastPath
      ? sql`(SELECT ${buildRowWatermarkExpr("cg")} FROM connection_grants cg WHERE ${heavy.connectionGrantsWhere}) AS connection_grants_wm`
      : sql`(SELECT (${heavy.connectionGrantsDigestExpr}) || chr(31) || (${buildRowWatermarkExpr("cg")}) FROM connection_grants cg WHERE ${heavy.connectionGrantsWhere}) AS connection_grants_pair`;

    const rows = await db.execute<Record<string, unknown>>(sql`
      WITH
        all_profile_bindings AS MATERIALIZED (
          SELECT profile_id, target_type, target_id, updated_at
          FROM tool_profile_bindings
          WHERE company_id = ${params.companyId}::uuid
        ),
        bound_profiles AS MATERIALIZED (
          SELECT DISTINCT profile_id
          FROM all_profile_bindings
          WHERE target_type != 'agent' OR target_id = ${params.agentId}::text
        ),
        any_bound_profiles AS MATERIALIZED (
          SELECT DISTINCT profile_id
          FROM all_profile_bindings
        ),
        agent_delegated_grants AS MATERIALIZED (
          SELECT id, grant_id, agent_id
          FROM connection_grant_delegations
          WHERE company_id = ${params.companyId}::uuid AND agent_id = ${params.agentId}::uuid
        ),
        agent_row AS (
          SELECT
            status,
            md5(coalesce(name, '') || ':' || coalesce(role, '') || ':' || coalesce(title, '') || ':' || coalesce(adapter_type, '') || ':' || coalesce(adapter_config::text, '') || ':' || coalesce(runtime_config::text, '') || ':' || coalesce(default_environment_id::text, '') || ':' || coalesce(permissions::text, '') || ':' || coalesce(metadata::text, '') || ':' || coalesce(lifecycle_state, '') || ':' || coalesce(lifecycle_holds::text, '')) AS config_digest
          FROM agents
          WHERE id = ${params.agentId}::uuid AND company_id = ${params.companyId}::uuid
        )
      SELECT
        (SELECT status FROM agent_row) AS agent_status,
        (SELECT config_digest FROM agent_row) AS agent_config_digest,
        (SELECT coalesce(max(created_at)::text, '') || ':' || count(*)::text FROM agent_config_revisions WHERE agent_id = ${params.agentId}::uuid AND company_id = ${params.companyId}::uuid) AS agent_config_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM company_skills WHERE company_id = ${params.companyId}::uuid) AS skills_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM company_skill_policies WHERE company_id = ${params.companyId}::uuid) AS skill_policies_rev,
        (SELECT coalesce(md5(string_agg(id::text || ':' || access_scope || ':' || enabled::text || ':' || revision::text || ':' || coalesce(removed_at::text, ''), ',' ORDER BY id)), '') || ':' || count(*)::text FROM company_skill_sources WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(id::text || ':' || project_id::text || ':' || coalesce(source_id::text, '') || ':' || active::text, ',' ORDER BY id)), '') || ':' || count(*)::text FROM project_skill_sources WHERE company_id = ${params.companyId}::uuid) AS skill_sources_rev,
        (SELECT coalesce(md5(string_agg(project_id::text || ':' || subject_type || ':' || subject_id, ',' ORDER BY project_id, subject_type, subject_id)), '') || ':' || count(*)::text FROM project_access_members WHERE company_id = ${params.companyId}::uuid AND (subject_type != 'agent' OR subject_id = ${params.agentId}::text)) || '|' || (SELECT coalesce(md5(string_agg(id::text || ':' || visibility || ':' || coalesce(privacy_owner_user_id, '') || ':' || coalesce(personal_owner_user_id, ''), ',' ORDER BY id)), '') || ':' || count(*)::text FROM projects WHERE company_id = ${params.companyId}::uuid) AS project_access_rev,
        ${companySecretsSelectExpr},
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM user_secret_definitions WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM company_secret_bindings WHERE company_id = ${params.companyId}::uuid AND ${bindingAppliesToAgent}) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM user_secret_declarations WHERE company_id = ${params.companyId}::uuid) AS secrets_rev_tail,
        ${toolConnectionsSelectExpr},
        ${connectionGrantsSelectExpr},
        (SELECT coalesce(md5(string_agg(grant_id::text || ':' || subject_type || ':' || subject_id, ',' ORDER BY id)), '') || ':' || count(*)::text FROM connection_grant_members WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(grant_id::text || ':' || agent_id::text, ',' ORDER BY id)), '') || ':' || count(*)::text FROM agent_delegated_grants) AS connection_grant_access_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM all_profile_bindings WHERE ${bindingAppliesToAgent}) AS tool_profile_bindings_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_policies WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(max(tp.updated_at)::text, '') || ':' || count(*)::text FROM tool_profiles tp INNER JOIN bound_profiles bp ON bp.profile_id = tp.id WHERE tp.company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(tp.id::text || ':' || tp.status || ':' || coalesce(tp.profile_key, '') || ':' || coalesce(tp.metadata::text, '') || ':' || (mb.profile_id IS NOT NULL)::text, ',' ORDER BY tp.id)), '') FROM tool_profiles tp LEFT JOIN any_bound_profiles mb ON mb.profile_id = tp.id WHERE tp.company_id = ${params.companyId}::uuid AND (tp.profile_key LIKE 'app:%' OR tp.metadata->>'source' = 'connection_intent')) || '|' || (SELECT coalesce(max(tpe.updated_at)::text, '') || ':' || count(*)::text FROM tool_profile_entries tpe INNER JOIN bound_profiles bp ON bp.profile_id = tpe.profile_id WHERE tpe.company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(connection_id::text || ':' || target_type || ':' || target_id, ',' ORDER BY id)), '') || ':' || count(*)::text FROM tool_connection_installs WHERE company_id = ${params.companyId}::uuid AND ${bindingAppliesToAgent}) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_catalog_entries WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_mcp_gateways WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_applications WHERE company_id = ${params.companyId}::uuid) AS tool_auth_policies_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_mcp_skills WHERE company_id = ${params.companyId}::uuid) AS tool_mcp_skills_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text || ':' || coalesce(md5(string_agg(principal_type || ':' || principal_id || ':' || status || ':' || coalesce(membership_role, ''), ',' ORDER BY id)), '') FROM company_memberships WHERE company_id = ${params.companyId}::uuid) AS company_memberships_rev,
        (SELECT coalesce(md5(string_agg(id::text || ':' || coalesce(connection_id::text, '') || ':' || coalesce(provider, '') || ':' || coalesce(status, '') || ':' || coalesce(assigned_agent_id::text, '') || ':' || coalesce(sponsor_user_id, '') || ':' || coalesce(publication_mode, '') || ':' || coalesce(external_execution_policy, '') || ':' || coalesce(communication_instructions, '') || ':' || coalesce(execution_defaults::text, ''), ',' ORDER BY id)), '') || ':' || count(*)::text FROM chat_endpoints WHERE company_id = ${params.companyId}::uuid AND assigned_agent_id = ${params.agentId}::uuid) AS chat_endpoints_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || coalesce(max(revision_id::text), '') || ':' || count(*)::text FROM agent_instruction_heads WHERE agent_id = ${params.agentId}::uuid AND company_id = ${params.companyId}::uuid) AS instruction_head_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM instance_settings) AS instance_settings_rev,
        (SELECT coalesce(project_id::text, '') || ':' || coalesce(work_mode, '') || ':' || coalesce(assignee_agent_id::text, '') || ':' || coalesce(md5(coalesce(description, '')), '') || ':' || coalesce(md5(coalesce(assignee_adapter_overrides::text, '')), '') FROM issues WHERE id = ${params.issueId}::uuid AND company_id = ${params.companyId}::uuid) AS issue_config_rev,
        (SELECT coalesce(revision::text, '') || ':' || coalesce(enabled::text, '') || ':' || coalesce(updated_at::text, '') FROM company_observability WHERE company_id = ${params.companyId}::uuid) AS observability_rev,
        (SELECT count(*)::text || ':' || coalesce(max(model_context_updated_at)::text, '') FROM tool_mcp_app_views WHERE company_id = ${params.companyId}::uuid AND issue_id = ${params.issueId}::uuid) AS mcp_app_views_rev,
        ${environmentExpr} AS environment_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM plugin_company_settings WHERE company_id = ${params.companyId}::uuid) AS plugin_settings_rev,
        ${wakeMentionsExpr} AS wake_comment_skill_mentions
    `);
    const row = Array.isArray(rows) ? rows[0] : (rows as { rows?: Record<string, unknown>[] })?.rows?.[0];
    if (!row) return { ok: false, reason: "empty_row" };
    const agentStatus = typeof row.agent_status === "string" ? row.agent_status : null;
    if (!agentStatus || agentStatus === "paused" || agentStatus === "terminated") {
      return { ok: false, reason: "agent_inactive" };
    }
    if (row.agent_config_digest == null || row.issue_config_rev == null) {
      return { ok: false, reason: "missing_agent_or_issue" };
    }

    let companySecretsDigest: string;
    let toolConnectionsRev: string;
    let connectionGrantsRev: string;
    let watermarks: WarmTurnHeavyTableWatermarks;

    if (params.prior) {
      const companySecretsWm = asString(row.company_secrets_wm);
      const toolConnectionsWm = asString(row.tool_connections_wm);
      const connectionGrantsWm = asString(row.connection_grants_wm);
      const needCompanySecrets = companySecretsWm !== params.prior.watermarks.companySecrets;
      const needToolConnections = toolConnectionsWm !== params.prior.watermarks.toolConnections;
      const needConnectionGrants = connectionGrantsWm !== params.prior.watermarks.connectionGrants;
      companySecretsDigest = splitSecretsHead(params.prior.fingerprint.secretsRev);
      toolConnectionsRev = params.prior.fingerprint.toolConnectionsRev;
      connectionGrantsRev = params.prior.fingerprint.connectionGrantsRev;
      watermarks = {
        companySecrets: companySecretsWm,
        toolConnections: toolConnectionsWm,
        connectionGrants: connectionGrantsWm,
      };

      if (needCompanySecrets || needToolConnections || needConnectionGrants) {
        const heavyCols: ReturnType<typeof sql>[] = [];
        if (needCompanySecrets) {
          heavyCols.push(sql`(SELECT (${heavy.companySecretsDigestExpr}) || chr(31) || (${buildRowWatermarkExpr()}) FROM company_secrets WHERE ${heavy.companySecretsWhere}) AS company_secrets_pair`);
        }
        if (needToolConnections) {
          heavyCols.push(sql`(SELECT (${heavy.toolConnectionsDigestExpr}) || chr(31) || (${buildRowWatermarkExpr()}) FROM tool_connections WHERE company_id = ${params.companyId}::uuid) AS tool_connections_pair`);
        }
        if (needConnectionGrants) {
          heavyCols.push(sql`(SELECT (${heavy.connectionGrantsDigestExpr}) || chr(31) || (${buildRowWatermarkExpr("cg")}) FROM connection_grants cg WHERE ${heavy.connectionGrantsWhere}) AS connection_grants_pair`);
        }
        const heavyCte = needConnectionGrants
          ? sql`WITH agent_delegated_grants AS MATERIALIZED (SELECT grant_id FROM connection_grant_delegations WHERE company_id = ${params.companyId}::uuid AND agent_id = ${params.agentId}::uuid) `
          : sql``;
        const heavyRows = await db.execute<Record<string, unknown>>(sql`${heavyCte}SELECT ${sql.join(heavyCols, sql`, `)}`);
        const heavyRow = Array.isArray(heavyRows)
          ? heavyRows[0]
          : (heavyRows as { rows?: Record<string, unknown>[] })?.rows?.[0];
        if (!heavyRow) return { ok: false, reason: "empty_row" };
        if (needCompanySecrets) {
          const parsed = splitDigestAndWatermark(heavyRow.company_secrets_pair);
          companySecretsDigest = parsed.digest;
          watermarks.companySecrets = parsed.watermark;
        }
        if (needToolConnections) {
          const parsed = splitDigestAndWatermark(heavyRow.tool_connections_pair);
          toolConnectionsRev = parsed.digest;
          watermarks.toolConnections = parsed.watermark;
        }
        if (needConnectionGrants) {
          const parsed = splitDigestAndWatermark(heavyRow.connection_grants_pair);
          connectionGrantsRev = parsed.digest;
          watermarks.connectionGrants = parsed.watermark;
        }
      }
    } else {
      const secretsPair = splitDigestAndWatermark(row.company_secrets_pair);
      const connectionsPair = splitDigestAndWatermark(row.tool_connections_pair);
      const grantsPair = splitDigestAndWatermark(row.connection_grants_pair);
      companySecretsDigest = secretsPair.digest;
      toolConnectionsRev = connectionsPair.digest;
      connectionGrantsRev = grantsPair.digest;
      watermarks = {
        companySecrets: secretsPair.watermark,
        toolConnections: connectionsPair.watermark,
        connectionGrants: grantsPair.watermark,
      };
    }

    const fingerprint: WarmTurnPrepareRevisionFingerprint = {
      agentConfigDigest: asString(row.agent_config_digest),
      agentConfigRev: asString(row.agent_config_rev),
      skillsRev: asString(row.skills_rev),
      skillPoliciesRev: asString(row.skill_policies_rev),
      skillSourcesRev: asString(row.skill_sources_rev),
      projectAccessRev: asString(row.project_access_rev),
      secretsRev: `${companySecretsDigest}|${asString(row.secrets_rev_tail)}`,
      toolConnectionsRev,
      connectionGrantsRev,
      connectionGrantAccessRev: asString(row.connection_grant_access_rev),
      toolProfileBindingsRev: asString(row.tool_profile_bindings_rev),
      toolAuthPoliciesRev: asString(row.tool_auth_policies_rev),
      toolMcpSkillsRev: asString(row.tool_mcp_skills_rev),
      companyMembershipsRev: asString(row.company_memberships_rev),
      chatEndpointsRev: asString(row.chat_endpoints_rev),
      instructionHeadRev: asString(row.instruction_head_rev),
      instanceSettingsRev: asString(row.instance_settings_rev),
      issueConfigRev: asString(row.issue_config_rev),
      observabilityRev: asString(row.observability_rev),
      mcpAppViewsRev: asString(row.mcp_app_views_rev),
      environmentRev: asString(row.environment_rev),
      pluginSettingsRev: asString(row.plugin_settings_rev),
    };
    const wakeCommentSkillMentions = Number(row.wake_comment_skill_mentions ?? 0);
    return {
      ok: true,
      fingerprint,
      watermarks,
      wakeCommentSkillMentions: Number.isFinite(wakeCommentSkillMentions) ? wakeCommentSkillMentions : 1,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const errorCode = error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined;
    logger.warn(
      { companyId: params.companyId, agentId: params.agentId, issueId: params.issueId, errorCode, errorMessage },
      "WarmTurnPrepareCache fingerprint query failed",
    );
    return { ok: false, reason: "sql_error", errorMessage, errorCode };
  }
}

export async function readWarmTurnPrepareRevisionFingerprint(
  db: Db,
  params: {
    companyId: string;
    agentId: string;
    issueId: string;
    selectedEnvironmentId?: string | null;
    wakeCommentIds?: readonly string[];
  },
): Promise<{ fingerprint: WarmTurnPrepareRevisionFingerprint; wakeCommentSkillMentions: number } | null> {
  const result = await readWarmTurnPrepareRevisionFingerprintDetailed(db, params);
  return result.ok ? { fingerprint: result.fingerprint, wakeCommentSkillMentions: result.wakeCommentSkillMentions } : null;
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
    observabilityCache: snapshot.observabilityCache.mode === "disabled"
      ? {
          mode: "disabled",
          observability: snapshot.observabilityCache.observability
            ? structuredClone(snapshot.observabilityCache.observability)
            : undefined,
        }
      : { ...snapshot.observabilityCache },
    connectionInstructions: snapshot.connectionInstructions ? { ...snapshot.connectionInstructions } : null,
    mcpAppContext: structuredClone(snapshot.mcpAppContext),
    skillSnapshotPatch: snapshot.skillSnapshotPatch ? structuredClone(snapshot.skillSnapshotPatch) : null,
    resolvedSkillVersions: snapshot.resolvedSkillVersions ? { ...snapshot.resolvedSkillVersions } : null,
    shadowedSkills: snapshot.shadowedSkills.map((entry) => ({ ...entry })),
    identityRedactorValues: [...snapshot.identityRedactorValues],
  };
}

export type WarmTurnPrepareCacheLookupResult =
  | { hit: true; snapshot: WarmTurnExecutionConfigurationSnapshot }
  | {
      hit: false;
      reason:
        | "no_entry"
        | "ttl_expired"
        | "input_digest_changed"
        | "skill_versions_changed"
        | "fingerprint_read_failed"
        | "wake_comment_skill_mentions"
        | "fingerprint_changed";
      changedFields?: string[];
      detail?: string;
    };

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
    watermarks?: WarmTurnHeavyTableWatermarks,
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
      ...(watermarks ? { watermarks: { ...watermarks } } : {}),
      snapshot: cloneWarmTurnExecutionConfigurationSnapshot(snapshot),
      cachedAtMs: this.now(),
    });
  }

  async getValidatedDetailed(
    db: Db,
    key: WarmTurnPrepareCacheKey,
    inputDigest: string,
    options?: {
      wakeCommentIds?: readonly string[];
      selectedEnvironmentId?: string | null;
      storedSkillVersions?: Record<string, string | null> | null;
      savedShadowedSkills?: ReadonlyArray<{ key: string; shadowedBy: string }>;
    },
  ): Promise<WarmTurnPrepareCacheLookupResult> {
    const formatted = formatWarmTurnPrepareCacheKey(key);
    const entry = this.entries.get(formatted);
    if (!entry) return { hit: false, reason: "no_entry" };
    if (this.now() - entry.cachedAtMs > this.ttlMs) {
      this.entries.delete(formatted);
      return { hit: false, reason: "ttl_expired" };
    }
    if (entry.inputDigest !== inputDigest) {
      this.entries.delete(formatted);
      return { hit: false, reason: "input_digest_changed" };
    }
    if (options?.storedSkillVersions) {
      const cachedVersions = entry.snapshot.resolvedSkillVersions;
      if (
        !cachedVersions ||
        canonicalSkillVersionsKey(options.storedSkillVersions) !== canonicalSkillVersionsKey(cachedVersions) ||
        canonicalShadowedSkillsKey(options.savedShadowedSkills) !== canonicalShadowedSkillsKey(entry.snapshot.shadowedSkills)
      ) {
        this.entries.delete(formatted);
        return { hit: false, reason: "skill_versions_changed" };
      }
    }
    const validation = await readWarmTurnPrepareRevisionFingerprintDetailed(db, {
      ...key,
      selectedEnvironmentId: options?.selectedEnvironmentId,
      wakeCommentIds: options?.wakeCommentIds,
      prior: entry.watermarks
        ? { fingerprint: entry.fingerprint, watermarks: entry.watermarks }
        : undefined,
    });
    if (!validation.ok) {
      this.entries.delete(formatted);
      return {
        hit: false,
        reason: "fingerprint_read_failed",
        detail: validation.errorCode ? `${validation.reason}:${validation.errorCode}` : validation.reason,
      };
    }
    if (validation.wakeCommentSkillMentions > 0) {
      this.entries.delete(formatted);
      return { hit: false, reason: "wake_comment_skill_mentions" };
    }
    const changedFields = diffFingerprints(entry.fingerprint, validation.fingerprint);
    if (changedFields.length > 0) {
      this.entries.delete(formatted);
      return { hit: false, reason: "fingerprint_changed", changedFields };
    }
    entry.watermarks = { ...validation.watermarks };
    this.entries.delete(formatted);
    this.entries.set(formatted, entry);
    return { hit: true, snapshot: cloneWarmTurnExecutionConfigurationSnapshot(entry.snapshot) };
  }

  async getValidated(
    db: Db,
    key: WarmTurnPrepareCacheKey,
    inputDigest: string,
    wakeCommentIds?: readonly string[],
    selectedEnvironmentId?: string | null,
    storedSkillVersions?: Record<string, string | null> | null,
    savedShadowedSkills?: ReadonlyArray<{ key: string; shadowedBy: string }>,
  ): Promise<WarmTurnExecutionConfigurationSnapshot | null> {
    const result = await this.getValidatedDetailed(db, key, inputDigest, {
      wakeCommentIds,
      selectedEnvironmentId,
      storedSkillVersions,
      savedShadowedSkills,
    });
    return result.hit ? result.snapshot : null;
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

export function getWarmTurnPrepareCacheIneligibilityReason(input: {
  issueId: string | null;
  context: Record<string, unknown>;
  hasStoredSkillVersions?: boolean;
  storedSkillVersionsInvalid?: boolean;
  agentStatus: string;
  trustPresetKind?: string;
  pinnedSkillTest: unknown;
  persistedNativeExecutionInput: unknown;
  adoptingLiveRunner?: boolean;
  acceptedPlanContinuationWake: boolean;
  routineId: string | null;
  usesCloudTrialInference: boolean;
}): string | null {
  if (!input.issueId) return "no_issue_id";
  if (input.agentStatus === "paused" || input.agentStatus === "terminated") return `agent_status:${input.agentStatus}`;
  if (input.trustPresetKind && input.trustPresetKind !== "standard") return `trust_preset:${input.trustPresetKind}`;
  if (input.context.forceFreshSession === true) return "force_fresh_session";
  if (input.context.refreshTools === true || input.context.paperclipRefreshTools === true) return "refresh_tools";
  if (input.storedSkillVersionsInvalid === true) return "stored_skill_versions_invalid";
  if (input.pinnedSkillTest) return "pinned_skill_test";
  if (input.persistedNativeExecutionInput) return "persisted_native_execution_input";
  if (input.adoptingLiveRunner) return "adopting_live_runner";
  if (input.acceptedPlanContinuationWake) return "accepted_plan_continuation_wake";
  if (input.routineId) return "routine_run";
  if (input.usesCloudTrialInference) return "cloud_trial_inference";
  return null;
}

export function recordWarmPrepareCacheLookupTelemetry(params: {
  runId: string;
  companyId: string;
  agentId: string;
  issueId: string | null;
  startedAtMs: number;
  endedAtMs: number;
  outcome: "hit" | "miss";
  reason: string;
  changedFields?: string[];
  detail?: string;
}): {
  name: string;
  parentName: string;
  startedAtMs: number;
  endedAtMs: number;
  attributes: Record<string, string>;
} {
  logger.info(
    {
      runId: params.runId,
      companyId: params.companyId,
      agentId: params.agentId,
      issueId: params.issueId,
      outcome: params.outcome,
      reason: params.reason,
      ...(params.changedFields?.length ? { changedFields: params.changedFields } : {}),
      ...(params.detail ? { detail: params.detail } : {}),
      elapsedMs: params.endedAtMs - params.startedAtMs,
    },
    params.outcome === "hit" ? "WarmTurnPrepareCache hit" : "WarmTurnPrepareCache miss",
  );
  return {
    name: "warm_prepare_cache",
    parentName: "task.prepare",
    startedAtMs: params.startedAtMs,
    endedAtMs: params.endedAtMs,
    attributes: {
      outcome: params.outcome,
      reason: params.reason,
      ...(params.changedFields?.length ? { changedFields: params.changedFields.join(",") } : {}),
      ...(params.detail ? { detail: params.detail } : {}),
    },
  };
}

export function resolveWarmPrepareCacheStoreSkipReason(
  beforeFp: WarmTurnFingerprintReadResult | null,
  afterFp: WarmTurnFingerprintReadResult | null,
): { reason: string; detail?: string } {
  if (!beforeFp) return { reason: "before_fp_missing" };
  if (!beforeFp.ok) {
    return {
      reason: `before_fp_failed:${beforeFp.reason}`,
      detail: beforeFp.errorCode ? `${beforeFp.errorCode}:${beforeFp.errorMessage ?? ""}` : beforeFp.errorMessage,
    };
  }
  if (beforeFp.wakeCommentSkillMentions > 0) return { reason: "wake_comment_skill_mentions" };
  if (!afterFp) return { reason: "after_fp_missing" };
  if (!afterFp.ok) {
    return {
      reason: `after_fp_failed:${afterFp.reason}`,
      detail: afterFp.errorCode ? `${afterFp.errorCode}:${afterFp.errorMessage ?? ""}` : afterFp.errorMessage,
    };
  }
  if (afterFp.wakeCommentSkillMentions > 0) return { reason: "wake_comment_skill_mentions" };
  return { reason: "before_after_fingerprint_changed" };
}

export function recordWarmPrepareCacheStoreTelemetry(params: {
  runId: string;
  companyId: string;
  agentId: string;
  issueId: string | null;
  startedAtMs: number;
  endedAtMs: number;
  stored: boolean;
  reason: string;
  changedFields?: string[];
  detail?: string;
  observabilityMode?: WarmTurnObservabilityCacheMode;
}): {
  name: string;
  parentName: string;
  startedAtMs: number;
  endedAtMs: number;
  attributes: Record<string, string | boolean>;
} {
  logger.info(
    {
      runId: params.runId,
      companyId: params.companyId,
      agentId: params.agentId,
      issueId: params.issueId,
      outcome: params.stored ? "stored" : "skipped",
      reason: params.reason,
      ...(params.changedFields?.length ? { changedFields: params.changedFields } : {}),
      ...(params.detail ? { detail: params.detail } : {}),
      ...(params.observabilityMode ? { observabilityMode: params.observabilityMode } : {}),
      elapsedMs: params.endedAtMs - params.startedAtMs,
    },
    params.stored ? "WarmTurnPrepareCache stored" : "WarmTurnPrepareCache store skipped",
  );
  const changedFieldsText = params.changedFields?.length
    ? params.changedFields.join(",").slice(0, 120)
    : undefined;
  const detailText = params.detail ? params.detail.slice(0, 120) : undefined;
  return {
    name: "warm_prepare_cache.store",
    parentName: "task.prepare",
    startedAtMs: params.startedAtMs,
    endedAtMs: params.endedAtMs,
    attributes: {
      stored: params.stored,
      skipReason: (params.stored ? "" : params.reason).slice(0, 120),
      reason: params.reason.slice(0, 120),
      ...(changedFieldsText ? { changedFields: changedFieldsText } : {}),
      ...(detailText ? { detail: detailText } : {}),
      ...(params.observabilityMode ? { observabilityMode: params.observabilityMode } : {}),
    },
  };
}

export function isWarmTurnPrepareCacheEligible(input: {
  issueId: string | null;
  context: Record<string, unknown>;
  hasStoredSkillVersions?: boolean;
  storedSkillVersionsInvalid?: boolean;
  agentStatus: string;
  trustPresetKind?: string;
  pinnedSkillTest: unknown;
  persistedNativeExecutionInput: unknown;
  adoptingLiveRunner?: boolean;
  acceptedPlanContinuationWake: boolean;
  routineId: string | null;
  usesCloudTrialInference: boolean;
}): boolean {
  return getWarmTurnPrepareCacheIneligibilityReason(input) === null;
}
