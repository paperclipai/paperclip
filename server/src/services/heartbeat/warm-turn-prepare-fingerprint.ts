import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { retryIdempotentDatabaseOperation } from "../../database-retry.js";
import { logger } from "../../middleware/logger.js";
import {
  VOLATILE_GITHUB_TENANT_KEYS,
  VOLATILE_OAUTH_TENANT_KEYS,
  VOLATILE_VERCEL_CONNECT_CREDENTIAL_KEYS,
} from "../tool-approval-target.js";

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

export interface WarmTurnHeavyTableWatermarks {
  toolConnections: string;
  connectionGrants: string;
  companySecrets: string;
  toolPolicies?: string;
  toolCatalogEntries?: string;
}

export interface WarmTurnIssueSnapshotOverrides {
  agentScopedIssueConfigRev: string;
  issueHasSkillMentions: boolean;
  hasIssueProfileBindings: boolean;
  hasIssueMcpGateways: boolean;
  hasIssueChatConversation: boolean;
  hasIssueScopedToolPolicies: boolean;
  hasAny: boolean;
}

export type WarmTurnFingerprintReadResult =
  | {
      ok: true;
      fingerprint: WarmTurnPrepareRevisionFingerprint;
      watermarks: WarmTurnHeavyTableWatermarks;
      wakeCommentSkillMentions: number;
      issueSnapshotOverrides: WarmTurnIssueSnapshotOverrides;
    }
  | { ok: false; reason: "empty_row" | "agent_inactive" | "missing_agent_or_issue" | "sql_error"; errorMessage?: string; errorCode?: string };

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

const TOOL_AUTH_POLICIES_SUBPART_NAMES = [
  "policies",
  "boundProfiles",
  "managedProfiles",
  "boundEntries",
  "installs",
  "catalog",
  "gateways",
  "applications",
] as const;

const VOLATILE_TOOL_CONNECTION_CONFIG_KEYS = [
  "mcpProtocolVersion",
  "mcpSessionRequired",
] as const;

const VOLATILE_TRUST_RULE_KEYS = [
  "hitCount",
  "lastHitAt",
] as const;

function asString(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function asBooleanFailClosed(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (value === "t" || value === "true" || value === 1) return true;
  if (value === "f" || value === "false" || value === 0) return false;
  return true;
}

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

export function diffToolAuthPoliciesSubParts(a: string, b: string): string[] {
  const partsA = a.split("|");
  const partsB = b.split("|");
  const changed: string[] = [];
  for (let i = 0; i < TOOL_AUTH_POLICIES_SUBPART_NAMES.length; i += 1) {
    if ((partsA[i] ?? "") !== (partsB[i] ?? "")) {
      changed.push(TOOL_AUTH_POLICIES_SUBPART_NAMES[i]!);
    }
  }
  return changed;
}

function splitSecretsHead(secretsRev: string): string {
  const idx = secretsRev.indexOf("|");
  return idx < 0 ? secretsRev : secretsRev.slice(0, idx);
}

function splitToolAuthPoliciesPart(rev: string, index: number): string | null {
  const parts = rev.split("|");
  return parts.length === TOOL_AUTH_POLICIES_SUBPART_NAMES.length ? (parts[index] ?? null) : null;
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
  const volatileGithubKeysSql = sql.join(
    VOLATILE_GITHUB_TENANT_KEYS.map((key) => sql`${key}`),
    sql`, `,
  );
  const volatileVercelConnectKeysSql = sql.join(
    VOLATILE_VERCEL_CONNECT_CREDENTIAL_KEYS.map((key) => sql`${key}`),
    sql`, `,
  );
  const volatileConnectionConfigKeysSql = sql.join(
    VOLATILE_TOOL_CONNECTION_CONFIG_KEYS.map((key) => sql`${key}`),
    sql`, `,
  );
  const volatileTrustRuleKeysSql = sql.join(
    VOLATILE_TRUST_RULE_KEYS.map((key) => sql`${key}`),
    sql`, `,
  );
  const buildNormalizedOAuthObjExpr = (oauthObj: ReturnType<typeof sql>) =>
    sql`jsonb_set(jsonb_set((${oauthObj}) - ARRAY[${volatileOAuthKeysSql}], '{scopes}', CASE WHEN jsonb_typeof((${oauthObj})->'scopes') = 'array' THEN (SELECT coalesce(jsonb_agg(DISTINCT elem ORDER BY elem), '[]'::jsonb) FROM jsonb_array_elements((${oauthObj})->'scopes') elem) ELSE coalesce((${oauthObj})->'scopes', 'null'::jsonb) END, false), '{requestedScopes}', CASE WHEN jsonb_typeof((${oauthObj})->'requestedScopes') = 'array' THEN (SELECT coalesce(jsonb_agg(DISTINCT elem ORDER BY elem), '[]'::jsonb) FROM jsonb_array_elements((${oauthObj})->'requestedScopes') elem) ELSE coalesce((${oauthObj})->'requestedScopes', 'null'::jsonb) END, false)`;
  const buildNormalizedConnectionConfigExpr = (col: ReturnType<typeof sql>) =>
    sql`((${col} - ARRAY[${volatileConnectionConfigKeysSql}]) || CASE WHEN jsonb_typeof(${col}->'oauth') = 'object' THEN jsonb_build_object('oauth', ${buildNormalizedOAuthObjExpr(sql`${col}->'oauth'`)}) ELSE '{}'::jsonb END || CASE WHEN jsonb_typeof(${col}->'providerMetadata'->'oauth') = 'object' THEN jsonb_build_object('providerMetadata', jsonb_set(${col}->'providerMetadata', '{oauth}', ${buildNormalizedOAuthObjExpr(sql`${col}->'providerMetadata'->'oauth'`)}, false)) ELSE '{}'::jsonb END || CASE WHEN jsonb_typeof(${col}->'github') = 'object' THEN jsonb_build_object('github', (${col}->'github') - ARRAY[${volatileGithubKeysSql}]) ELSE '{}'::jsonb END)`;
  const normalizedOAuthTenantExpr = sql`CASE WHEN jsonb_typeof(cg.provider_tenant->'oauth') = 'object' THEN ${buildNormalizedOAuthObjExpr(sql`cg.provider_tenant->'oauth'`)} ELSE coalesce(cg.provider_tenant->'oauth', 'null'::jsonb) END`;
  const normalizedGithubTenantExpr = sql`CASE WHEN jsonb_typeof(cg.provider_tenant->'github') = 'object' THEN (cg.provider_tenant->'github') - ARRAY[${volatileGithubKeysSql}] ELSE coalesce(cg.provider_tenant->'github', 'null'::jsonb) END`;
  const normalizedExternalCredentialExpr = sql`CASE WHEN jsonb_typeof(cg.external_credential) = 'object' AND cg.external_credential->>'provider' = 'vercel_connect' THEN (cg.external_credential - ARRAY[${volatileVercelConnectKeysSql}]) ELSE cg.external_credential END`;
  const normalizedConnConfigExpr = buildNormalizedConnectionConfigExpr(sql`tc.config`);
  const normalizedConnTransportConfigExpr = buildNormalizedConnectionConfigExpr(sql`tc.transport_config`);
  const normalizedConnExternalCredentialExpr = sql`CASE WHEN jsonb_typeof(tc.external_credential) = 'object' AND tc.external_credential->>'provider' = 'vercel_connect' THEN (tc.external_credential - ARRAY[${volatileVercelConnectKeysSql}]) ELSE tc.external_credential END`;
  const normalizedPolicyConfigExpr = sql`CASE WHEN jsonb_typeof(config->'trustRule') = 'object' THEN jsonb_set(config, '{trustRule}', (config->'trustRule') - ARRAY[${volatileTrustRuleKeysSql}], false) ELSE config END`;
  const companySecretsDigestExpr = sql`coalesce(md5(string_agg(id::text || ':' || status || ':' || visibility || ':' || coalesce(privacy_owner_user_id, '') || ':' || coalesce(owner_team_id::text, '') || ':' || ai_session_epoch::text || ':' || coalesce(deleted_at::text, '') || ':' || coalesce(external_ref, '') || ':' || coalesce(key, ''), ',' ORDER BY id)), '') || ':' || count(*)::text`;
  const toolConnectionsDigestExpr = sql`coalesce(md5(string_agg(tc.id::text || ':' || tc.application_id::text || ':' || tc.name || ':' || tc.uid || ':' || tc.connection_kind || ':' || tc.connection_purpose || ':' || tc.ownership || ':' || tc.transport || ':' || tc.auth_kind || ':' || tc.credential_source || ':' || tc.credential_policy || ':' || tc.status || ':' || tc.health_status || ':' || tc.enabled::text || ':' || coalesce(tc.agent_instructions::text, '') || ':' || coalesce((${normalizedConnConfigExpr})::text, '') || ':' || coalesce((${normalizedConnTransportConfigExpr})::text, '') || ':' || coalesce(tc.credential_refs::text, '') || ':' || coalesce(tc.credential_secret_refs::text, '') || ':' || coalesce((${normalizedConnExternalCredentialExpr})::text, '') || ':' || coalesce(tc.credential_destinations::text, ''), ',' ORDER BY tc.id)), '') || ':' || count(*)::text`;
  const connectionGrantsDigestExpr = sql`coalesce(md5(string_agg(cg.id::text || ':' || cg.connection_id::text || ':' || cg.kind || ':' || coalesce(cg.subject_user_id, '') || ':' || coalesce(cg.subject_agent_id::text, '') || ':' || cg.status || ':' || cg.is_default::text || ':' || coalesce(cg.revoked_at::text, '') || ':' || coalesce(cg.credential_secret_refs::text, '') || ':' || coalesce((${normalizedExternalCredentialExpr})::text, '') || ':' || coalesce(jsonb_set(jsonb_set(coalesce(cg.provider_tenant, '{}'::jsonb), '{oauth}', ${normalizedOAuthTenantExpr}, false), '{github}', ${normalizedGithubTenantExpr}, false)::text, ''), ',' ORDER BY cg.id)), '') || ':' || count(*)::text`;
  const toolPoliciesDigestExpr = sql`coalesce(md5(string_agg(id::text || ':' || policy_type || ':' || priority::text || ':' || enabled::text || ':' || coalesce(selectors::text, '') || ':' || coalesce(conditions::text, '') || ':' || coalesce((${normalizedPolicyConfigExpr})::text, ''), ',' ORDER BY id)), '') || ':' || count(*)::text`;
  const toolCatalogEntriesDigestExpr = sql`coalesce(md5(string_agg(tce.id::text || ':' || tce.connection_id::text || ':' || coalesce(tce.application_id::text, '') || ':' || tce.entry_kind || ':' || tce.name || ':' || tce.tool_name || ':' || tce.status || ':' || tce.risk_level || ':' || tce.is_read_only::text || ':' || tce.is_write::text || ':' || tce.is_destructive::text || ':' || tce.version_hash || ':' || coalesce(tce.schema_hash, '') || ':' || coalesce(tce.quarantined_at::text, ''), ',' ORDER BY tce.id)), '') || ':' || count(*)::text`;
  const companySecretsWhere = sql`company_id = ${companyId}::uuid AND system_purpose IS NULL AND (owner_agent_id IS NULL OR owner_agent_id = ${agentId}::uuid)`;
  const toolConnectionsWhere = sql`tc.company_id = ${companyId}::uuid AND tc.connection_purpose != 'ai' AND (tc.connection_purpose != 'channel' OR tc.id NOT IN (SELECT connection_id FROM any_chat_endpoint_connections) OR tc.id IN (SELECT connection_id FROM relevant_channel_connections) OR tc.application_id IN (SELECT application_id FROM bound_profile_applications))`;
  const connectionGrantsWhere = sql`cg.company_id = ${companyId}::uuid AND (cg.kind != 'agent' OR cg.subject_agent_id = ${agentId}::uuid OR EXISTS (SELECT 1 FROM agent_delegated_grants adg WHERE adg.grant_id = cg.id))`;
  return {
    companySecretsDigestExpr,
    toolConnectionsDigestExpr,
    connectionGrantsDigestExpr,
    toolPoliciesDigestExpr,
    toolCatalogEntriesDigestExpr,
    companySecretsWhere,
    toolConnectionsWhere,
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
    allowSyntheticPrewarmIssue?: boolean;
    prewarmOriginKind?: "manual" | "onboarding_first_task";
    prewarmProjectId?: string | null;
  },
): Promise<WarmTurnFingerprintReadResult> {
  try {
    const wakeCommentIds = (params.wakeCommentIds ?? []).filter(
      (id) => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id),
    );
    const wakeCommentIdsArraySql =
      wakeCommentIds.length > 0
        ? sql`ARRAY[${sql.join(wakeCommentIds.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[]`
        : sql`ARRAY[]::uuid[]`;
    const wakeMentionsExpr =
      wakeCommentIds.length > 0
        ? sql`(SELECT count(*)::int FROM issue_comments WHERE company_id = ${params.companyId}::uuid AND issue_id = ${params.issueId}::uuid AND id = ANY(${wakeCommentIdsArraySql}) AND (body LIKE '%skill://%' OR body LIKE '%app://%'))`
        : sql`0::int`;
    const environmentExpr =
      params.selectedEnvironmentId && /^[0-9a-f-]{36}$/i.test(params.selectedEnvironmentId)
        ? sql`(SELECT coalesce(status, '') || ':' || coalesce(driver, '') || ':' || md5(coalesce(config::text, '') || ':' || coalesce(env_vars::text, '') || ':' || coalesce(metadata::text, '')) FROM environments WHERE id = ${params.selectedEnvironmentId}::uuid)`
        : sql`''::text`;
    const bindingAppliesToAgent = sql`(target_type != 'agent' OR target_id = ${params.agentId}::text)`;
    const syntheticProjectId =
      params.allowSyntheticPrewarmIssue === true &&
      typeof params.prewarmProjectId === "string" &&
      /^[0-9a-f-]{36}$/i.test(params.prewarmProjectId)
        ? params.prewarmProjectId
        : null;

    const priorCompanySecretsWm = params.prior?.watermarks.companySecrets ?? null;
    const priorCompanySecretsDigest = params.prior ? splitSecretsHead(params.prior.fingerprint.secretsRev) : null;
    const priorToolConnectionsWm = params.prior?.watermarks.toolConnections ?? null;
    const priorToolConnectionsDigest = params.prior?.fingerprint.toolConnectionsRev ?? null;
    const priorConnectionGrantsWm = params.prior?.watermarks.connectionGrants ?? null;
    const priorConnectionGrantsDigest = params.prior?.fingerprint.connectionGrantsRev ?? null;
    const priorToolPoliciesWm = params.prior?.watermarks.toolPolicies ?? null;
    const priorToolPoliciesDigest = params.prior ? splitToolAuthPoliciesPart(params.prior.fingerprint.toolAuthPoliciesRev, 0) : null;
    const priorToolCatalogEntriesWm = params.prior?.watermarks.toolCatalogEntries ?? null;
    const priorToolCatalogEntriesDigest = params.prior ? splitToolAuthPoliciesPart(params.prior.fingerprint.toolAuthPoliciesRev, 5) : null;

    const companySecretsWhere = sql`company_id = ${params.companyId}::uuid AND system_purpose IS NULL AND (owner_agent_id IS NULL OR owner_agent_id = ${params.agentId}::uuid)`;
    const toolConnectionsWhere = sql`tc.company_id = ${params.companyId}::uuid AND tc.connection_purpose != 'ai' AND (tc.connection_purpose != 'channel' OR tc.id NOT IN (SELECT connection_id FROM any_chat_endpoint_connections) OR tc.id IN (SELECT connection_id FROM relevant_channel_connections) OR tc.application_id IN (SELECT application_id FROM bound_profile_applications))`;
    const connectionGrantsWhere = sql`cg.company_id = ${params.companyId}::uuid AND (cg.kind != 'agent' OR cg.subject_agent_id = ${params.agentId}::uuid OR EXISTS (SELECT 1 FROM agent_delegated_grants adg WHERE adg.grant_id = cg.id))`;

    const buildIssueAndAgentCtesSql = () => sql`
        issue_skill_mentions AS MATERIALIZED (
          SELECT
            count(*)::int AS mention_count,
            coalesce(md5(string_agg(id::text || ':' || (extract(epoch from updated_at) * 1000000)::bigint::text || ':' || md5(coalesce(body, '')), ',' ORDER BY id)), '') AS mentions_rev
          FROM issue_comments
          WHERE company_id = ${params.companyId}::uuid
            AND issue_id = ${params.issueId}::uuid
            AND deleted_at IS NULL
            AND body LIKE '%skill://%'
        ),
        issue_row AS MATERIALIZED (
          SELECT
            project_id,
            coalesce(project_id::text, '') || ':' || coalesce(work_mode, '') || ':' || coalesce(assignee_agent_id::text, '') || ':' || coalesce(responsible_user_id, '') || ':' || coalesce(created_by_user_id, '') || ':' || coalesce(md5(coalesce(title, '')), '') || ':' || coalesce(md5(coalesce(description, '')), '') || ':' || coalesce(md5(coalesce(assignee_adapter_overrides::text, '')), '') || ':' || coalesce((SELECT mentions_rev FROM issue_skill_mentions), '') AS issue_config_rev,
            coalesce(project_id::text, '') || ':' || coalesce(work_mode, '') || ':' || coalesce(assignee_agent_id::text, '') || ':' || coalesce(origin_kind, '') || ':' || coalesce(md5(coalesce(assignee_adapter_overrides::text, '')), '') AS agent_scoped_issue_config_rev,
            (
              coalesce(title, '') LIKE '%skill://%'
              OR coalesce(description, '') LIKE '%skill://%'
              OR coalesce((SELECT mention_count FROM issue_skill_mentions), 0) > 0
            ) AS issue_has_skill_mentions
          FROM issues
          WHERE id = ${params.issueId}::uuid AND company_id = ${params.companyId}::uuid
        ),
        agent_row AS (
          SELECT
            status,
            md5(coalesce(name, '') || ':' || coalesce(role, '') || ':' || coalesce(title, '') || ':' || coalesce(adapter_type, '') || ':' || coalesce(adapter_config::text, '') || ':' || coalesce(runtime_config::text, '') || ':' || coalesce(default_environment_id::text, '') || ':' || coalesce(permissions::text, '') || ':' || coalesce(metadata::text, '') || ':' || coalesce(lifecycle_state, '') || ':' || coalesce(lifecycle_holds::text, '')) AS config_digest
          FROM agents
          WHERE id = ${params.agentId}::uuid AND company_id = ${params.companyId}::uuid
        ),
        company_secrets_wm AS MATERIALIZED (
          SELECT ${buildRowWatermarkExpr()} AS wm
          FROM company_secrets
          WHERE ${companySecretsWhere}
        ),
        tool_policies_wm AS MATERIALIZED (
          SELECT
            ${buildRowWatermarkExpr()} AS wm,
            coalesce(bool_or(enabled = true AND jsonb_typeof(selectors) = 'object' AND (selectors ? 'issueId' OR selectors ? 'issueIds')), false) AS has_issue_scoped
          FROM tool_policies
          WHERE company_id = ${params.companyId}::uuid
        )`;

    const buildToolProfileCtesSql = (projectIdLookupSql: ReturnType<typeof sql>) => sql`
        relevant_mcp_gateways AS MATERIALIZED (
          SELECT g.id, g.profile_id, g.status, g.name, g.slug, g.default_profile_mode, g.archived_at, g.agent_id, g.project_id, g.issue_id
          FROM tool_mcp_gateways g
          INNER JOIN tool_profiles tp ON tp.id = g.profile_id AND tp.company_id = g.company_id
          WHERE g.company_id = ${params.companyId}::uuid
            AND (g.agent_id IS NULL OR g.agent_id = ${params.agentId}::uuid)
            AND NOT (tp.profile_key LIKE 'native:%' OR coalesce(tp.metadata->>'source', '') = 'paperclip_runner')
        ),
        all_profile_bindings AS MATERIALIZED (
          SELECT profile_id, target_type, target_id, updated_at
          FROM tool_profile_bindings
          WHERE company_id = ${params.companyId}::uuid
        ),
        relevant_profile_bindings AS MATERIALIZED (
          SELECT profile_id, updated_at
          FROM all_profile_bindings
          WHERE target_type = 'company'
            OR (target_type = 'agent' AND target_id = ${params.agentId}::text)
            OR (target_type = 'issue' AND target_id = ${params.issueId}::text)
            OR (target_type = 'project' AND target_id = coalesce(${projectIdLookupSql}, ${syntheticProjectId}::text))
            OR target_type = 'routine'
            OR target_type = 'team'
            OR (target_type = 'gateway' AND target_id IN (SELECT id::text FROM relevant_mcp_gateways))
        ),
        bound_profiles AS MATERIALIZED (
          SELECT DISTINCT profile_id
          FROM relevant_profile_bindings
        ),
        any_bound_profiles AS MATERIALIZED (
          SELECT DISTINCT profile_id
          FROM all_profile_bindings
        ),
        bound_profile_entries AS MATERIALIZED (
          SELECT tpe.connection_id, tpe.application_id, tpe.catalog_entry_id, tpe.updated_at
          FROM bound_profiles bp
          CROSS JOIN LATERAL (
            SELECT tpe.connection_id, tpe.application_id, tpe.catalog_entry_id, tpe.updated_at
            FROM tool_profile_entries tpe
            WHERE tpe.company_id = ${params.companyId}::uuid
              AND tpe.profile_id = bp.profile_id
            OFFSET 0
          ) tpe
        ),
        company_chat_endpoints AS MATERIALIZED (
          SELECT id, connection_id, provider, status, assigned_agent_id, sponsor_user_id, publication_mode, external_execution_policy, communication_instructions, execution_defaults
          FROM chat_endpoints
          WHERE company_id = ${params.companyId}::uuid
        ),
        agent_connection_installs AS MATERIALIZED (
          SELECT id, connection_id, target_type, target_id
          FROM tool_connection_installs
          WHERE company_id = ${params.companyId}::uuid
            AND (target_type != 'agent' OR target_id = ${params.agentId}::text)
        ),
        any_chat_endpoint_connections AS MATERIALIZED (
          SELECT DISTINCT connection_id
          FROM company_chat_endpoints
          WHERE connection_id IS NOT NULL
        ),
        relevant_channel_connections AS MATERIALIZED (
          SELECT connection_id
          FROM company_chat_endpoints
          WHERE connection_id IS NOT NULL
            AND (assigned_agent_id IS NULL OR assigned_agent_id = ${params.agentId}::uuid)
          UNION
          SELECT connection_id
          FROM agent_connection_installs
          UNION
          SELECT connection_id
          FROM bound_profile_entries
          WHERE connection_id IS NOT NULL
          UNION
          SELECT tce.connection_id
          FROM bound_profile_entries bpe
          INNER JOIN tool_catalog_entries tce ON tce.id = bpe.catalog_entry_id
          WHERE bpe.catalog_entry_id IS NOT NULL AND tce.company_id = ${params.companyId}::uuid
        ),
        bound_profile_applications AS MATERIALIZED (
          SELECT DISTINCT application_id
          FROM bound_profile_entries
          WHERE application_id IS NOT NULL
        ),
        agent_delegated_grants AS MATERIALIZED (
          SELECT id, grant_id, agent_id
          FROM connection_grant_delegations
          WHERE company_id = ${params.companyId}::uuid AND agent_id = ${params.agentId}::uuid
        ),
        relevant_tool_connections AS MATERIALIZED (
          SELECT tc.id, tc.updated_at, tc.xmin, tc.ctid
          FROM tool_connections tc
          WHERE ${toolConnectionsWhere}
        ),
        tool_connections_wm AS MATERIALIZED (
          SELECT ${buildRowWatermarkExpr()} AS wm
          FROM relevant_tool_connections
        ),
        connection_grants_wm AS MATERIALIZED (
          SELECT ${buildRowWatermarkExpr("cg")} AS wm
          FROM connection_grants cg
          WHERE ${connectionGrantsWhere}
        ),
        tool_catalog_entries_wm AS MATERIALIZED (
          SELECT ${buildRowWatermarkExpr("tce")} AS wm
          FROM tool_catalog_entries tce
          WHERE tce.company_id = ${params.companyId}::uuid
            AND tce.connection_id IN (SELECT id FROM relevant_tool_connections)
        )`;

    const buildCommonCtesSql = () => sql`
        ${buildIssueAndAgentCtesSql()},
        ${buildToolProfileCtesSql(sql`(SELECT project_id::text FROM issue_row)`)}`;

    const heavy = buildHeavyDigestExpressions(params.companyId, params.agentId);
    const rows = await retryIdempotentDatabaseOperation(() =>
      db.execute<Record<string, unknown>>(sql`
      WITH ${buildCommonCtesSql()}
      SELECT
        (SELECT status FROM agent_row) AS agent_status,
        (SELECT config_digest FROM agent_row) AS agent_config_digest,
        (SELECT coalesce(max(created_at)::text, '') || ':' || count(*)::text FROM agent_config_revisions WHERE agent_id = ${params.agentId}::uuid AND company_id = ${params.companyId}::uuid) AS agent_config_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM company_skills WHERE company_id = ${params.companyId}::uuid) AS skills_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM company_skill_policies WHERE company_id = ${params.companyId}::uuid) AS skill_policies_rev,
        (SELECT coalesce(md5(string_agg(id::text || ':' || access_scope || ':' || enabled::text || ':' || revision::text || ':' || coalesce(removed_at::text, ''), ',' ORDER BY id)), '') || ':' || count(*)::text FROM company_skill_sources WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(id::text || ':' || project_id::text || ':' || coalesce(source_id::text, '') || ':' || active::text, ',' ORDER BY id)), '') || ':' || count(*)::text FROM project_skill_sources WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(id::text || ':' || team_id::text || ':' || skill_source_id::text, ',' ORDER BY id)), '') || ':' || count(*)::text FROM team_skill_sources WHERE company_id = ${params.companyId}::uuid) AS skill_sources_rev,
        (SELECT coalesce(md5(string_agg(project_id::text || ':' || subject_type || ':' || subject_id, ',' ORDER BY project_id, subject_type, subject_id)), '') || ':' || count(*)::text FROM project_access_members WHERE company_id = ${params.companyId}::uuid AND (subject_type != 'agent' OR subject_id = ${params.agentId}::text)) || '|' || (SELECT coalesce(md5(string_agg(id::text || ':' || visibility || ':' || coalesce(privacy_owner_user_id, '') || ':' || coalesce(personal_owner_user_id, ''), ',' ORDER BY id)), '') || ':' || count(*)::text FROM projects WHERE company_id = ${params.companyId}::uuid) AS project_access_rev,
        (SELECT wm FROM company_secrets_wm) AS company_secrets_wm,
        CASE
          WHEN ${priorCompanySecretsWm}::text IS NOT NULL AND (SELECT wm FROM company_secrets_wm) = ${priorCompanySecretsWm}::text
            THEN ${priorCompanySecretsDigest}::text
          ELSE (SELECT ${heavy.companySecretsDigestExpr} FROM company_secrets WHERE ${heavy.companySecretsWhere})
        END || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM user_secret_definitions WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM company_secret_bindings WHERE company_id = ${params.companyId}::uuid AND ${bindingAppliesToAgent}) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM user_secret_declarations WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(id::text || ':' || provider || ':' || status || ':' || is_default::text || ':' || coalesce(disabled_at::text, '') || ':' || coalesce(config::text, ''), ',' ORDER BY id)), '') || ':' || count(*)::text FROM company_secret_provider_configs WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(secret_id::text || ':' || subject_type || ':' || subject_id || ':' || access_level, ',' ORDER BY secret_id, subject_type, subject_id)), '') || ':' || count(*)::text FROM company_secret_access_members WHERE company_id = ${params.companyId}::uuid AND (subject_type != 'agent' OR subject_id = ${params.agentId}::text)) AS secrets_rev,
        (SELECT wm FROM tool_connections_wm) AS tool_connections_wm,
        CASE
          WHEN ${priorToolConnectionsWm}::text IS NOT NULL AND (SELECT wm FROM tool_connections_wm) = ${priorToolConnectionsWm}::text
            THEN ${priorToolConnectionsDigest}::text
          ELSE (SELECT ${heavy.toolConnectionsDigestExpr} FROM tool_connections tc WHERE tc.id IN (SELECT id FROM relevant_tool_connections))
        END AS tool_connections_rev,
        (SELECT wm FROM connection_grants_wm) AS connection_grants_wm,
        CASE
          WHEN ${priorConnectionGrantsWm}::text IS NOT NULL AND (SELECT wm FROM connection_grants_wm) = ${priorConnectionGrantsWm}::text
            THEN ${priorConnectionGrantsDigest}::text
          ELSE (SELECT ${heavy.connectionGrantsDigestExpr} FROM connection_grants cg WHERE ${heavy.connectionGrantsWhere})
        END AS connection_grants_rev,
        (SELECT wm FROM tool_policies_wm) AS tool_policies_wm,
        (SELECT wm FROM tool_catalog_entries_wm) AS tool_catalog_entries_wm,
        (SELECT coalesce(md5(string_agg(grant_id::text || ':' || subject_type || ':' || subject_id, ',' ORDER BY id)), '') || ':' || count(*)::text FROM connection_grant_members WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(grant_id::text || ':' || agent_id::text, ',' ORDER BY id)), '') || ':' || count(*)::text FROM agent_delegated_grants) AS connection_grant_access_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM relevant_profile_bindings) AS tool_profile_bindings_rev,
        CASE
          WHEN ${priorToolPoliciesWm}::text IS NOT NULL AND ${priorToolPoliciesDigest}::text IS NOT NULL AND (SELECT wm FROM tool_policies_wm) = ${priorToolPoliciesWm}::text
            THEN ${priorToolPoliciesDigest}::text
          ELSE (SELECT ${heavy.toolPoliciesDigestExpr} FROM tool_policies WHERE company_id = ${params.companyId}::uuid)
        END || '|' || (SELECT coalesce(md5(string_agg(tp.id::text || ':' || tp.status || ':' || tp.default_action || ':' || coalesce(tp.profile_key, '') || ':' || coalesce(tp.metadata::text, ''), ',' ORDER BY tp.id)), '') || ':' || count(*)::text FROM bound_profiles bp CROSS JOIN LATERAL (SELECT tp.id, tp.status, tp.default_action, tp.profile_key, tp.metadata FROM tool_profiles tp WHERE tp.company_id = ${params.companyId}::uuid AND tp.id = bp.profile_id OFFSET 0) tp) || '|' || (SELECT coalesce(md5(string_agg(tp.id::text || ':' || tp.status || ':' || coalesce(tp.profile_key, '') || ':' || coalesce(tp.metadata::text, '') || ':' || (mb.profile_id IS NOT NULL)::text, ',' ORDER BY tp.id)), '') FROM tool_profiles tp LEFT JOIN any_bound_profiles mb ON mb.profile_id = tp.id WHERE tp.company_id = ${params.companyId}::uuid AND tp.profile_key NOT LIKE 'native:%' AND (tp.profile_key LIKE 'app:%' OR tp.metadata->>'source' = 'connection_intent')) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM bound_profile_entries) || '|' || (SELECT coalesce(md5(string_agg(connection_id::text || ':' || target_type || ':' || target_id, ',' ORDER BY id)), '') || ':' || count(*)::text FROM agent_connection_installs) || '|' || CASE
          WHEN ${priorToolCatalogEntriesWm}::text IS NOT NULL AND ${priorToolCatalogEntriesDigest}::text IS NOT NULL AND (SELECT wm FROM tool_catalog_entries_wm) = ${priorToolCatalogEntriesWm}::text
            THEN ${priorToolCatalogEntriesDigest}::text
          ELSE (SELECT ${heavy.toolCatalogEntriesDigestExpr} FROM tool_catalog_entries tce WHERE tce.company_id = ${params.companyId}::uuid AND tce.connection_id IN (SELECT id FROM relevant_tool_connections))
        END || '|' || (SELECT coalesce(md5(string_agg(g.id::text || ':' || g.profile_id::text || ':' || g.status || ':' || g.name || ':' || g.slug || ':' || g.default_profile_mode || ':' || coalesce(g.archived_at::text, '') || ':' || coalesce(g.agent_id::text, '') || ':' || coalesce(g.project_id::text, '') || ':' || coalesce(g.issue_id::text, ''), ',' ORDER BY g.id)), '') || ':' || count(*)::text FROM relevant_mcp_gateways g) || '|' || (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_applications WHERE company_id = ${params.companyId}::uuid) AS tool_auth_policies_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM tool_mcp_skills WHERE company_id = ${params.companyId}::uuid) AS tool_mcp_skills_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text || ':' || coalesce(md5(string_agg(principal_type || ':' || principal_id || ':' || status || ':' || coalesce(membership_role, ''), ',' ORDER BY id)), '') FROM company_memberships WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(id::text || ':' || default_resource_visibility || ':' || coalesce(archived_at::text, '') || ':' || updated_at::text || ':' || xmin::text, ',' ORDER BY id)), '') || ':' || count(*)::text FROM teams WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(team_id::text || ':' || subject_type || ':' || subject_id || ':' || role || ':' || xmin::text, ',' ORDER BY id)), '') || ':' || count(*)::text FROM team_members WHERE company_id = ${params.companyId}::uuid) AS company_memberships_rev,
        (SELECT coalesce(md5(string_agg(id::text || ':' || coalesce(connection_id::text, '') || ':' || coalesce(provider, '') || ':' || coalesce(status, '') || ':' || coalesce(assigned_agent_id::text, '') || ':' || coalesce(sponsor_user_id, '') || ':' || coalesce(publication_mode, '') || ':' || coalesce(external_execution_policy, '') || ':' || coalesce(communication_instructions, '') || ':' || coalesce(execution_defaults::text, ''), ',' ORDER BY id)), '') || ':' || count(*)::text FROM company_chat_endpoints WHERE assigned_agent_id = ${params.agentId}::uuid) AS chat_endpoints_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || coalesce(max(revision_id::text), '') || ':' || count(*)::text FROM agent_instruction_heads WHERE agent_id = ${params.agentId}::uuid AND company_id = ${params.companyId}::uuid) AS instruction_head_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM instance_settings) AS instance_settings_rev,
        (SELECT issue_config_rev FROM issue_row) AS issue_config_rev,
        (SELECT agent_scoped_issue_config_rev FROM issue_row) AS agent_scoped_issue_config_rev,
        (SELECT issue_has_skill_mentions FROM issue_row) AS issue_has_skill_mentions,
        EXISTS (SELECT 1 FROM all_profile_bindings WHERE target_type = 'issue' AND target_id = ${params.issueId}::text) AS has_issue_profile_bindings,
        EXISTS (SELECT 1 FROM relevant_mcp_gateways WHERE issue_id = ${params.issueId}::uuid) AS has_issue_mcp_gateways,
        EXISTS (SELECT 1 FROM chat_conversations WHERE company_id = ${params.companyId}::uuid AND issue_id = ${params.issueId}::uuid) AS has_issue_chat_conversation,
        (SELECT has_issue_scoped FROM tool_policies_wm) AS has_issue_scoped_tool_policies,
        (SELECT coalesce(revision::text, '') || ':' || coalesce(enabled::text, '') || ':' || coalesce(updated_at::text, '') FROM company_observability WHERE company_id = ${params.companyId}::uuid) AS observability_rev,
        (SELECT count(*)::text || ':' || coalesce(max(model_context_updated_at)::text, '') FROM tool_mcp_app_views WHERE company_id = ${params.companyId}::uuid AND issue_id = ${params.issueId}::uuid) AS mcp_app_views_rev,
        ${environmentExpr} AS environment_rev,
        (SELECT coalesce(max(updated_at)::text, '') || ':' || count(*)::text FROM plugin_company_settings WHERE company_id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(ai_billing_policy, '') FROM companies WHERE id = ${params.companyId}::uuid) || '|' || (SELECT coalesce(md5(string_agg(plugin_key || ':' || version || ':' || status || ':' || updated_at::text || ':' || xmin::text, ',' ORDER BY id)), '') || ':' || count(*)::text FROM plugins) AS plugin_settings_rev,
        ${wakeMentionsExpr} AS wake_comment_skill_mentions
    `),
    );
    const row = Array.isArray(rows) ? rows[0] : (rows as { rows?: Record<string, unknown>[] })?.rows?.[0];
    if (!row) return { ok: false, reason: "empty_row" };
    const agentStatus = typeof row.agent_status === "string" ? row.agent_status : null;
    if (!agentStatus || agentStatus === "paused" || agentStatus === "terminated") {
      return { ok: false, reason: "agent_inactive" };
    }
    const syntheticIssueMissing = params.allowSyntheticPrewarmIssue === true && row.issue_config_rev == null;
    if (row.agent_config_digest == null || (!syntheticIssueMissing && row.issue_config_rev == null)) {
      return { ok: false, reason: "missing_agent_or_issue" };
    }

    const watermarks: WarmTurnHeavyTableWatermarks = {
      companySecrets: asString(row.company_secrets_wm),
      toolConnections: asString(row.tool_connections_wm),
      connectionGrants: asString(row.connection_grants_wm),
      toolPolicies: asString(row.tool_policies_wm),
      toolCatalogEntries: asString(row.tool_catalog_entries_wm),
    };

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
      issueConfigRev: syntheticIssueMissing ? "" : asString(row.issue_config_rev),
      observabilityRev: asString(row.observability_rev),
      mcpAppViewsRev: asString(row.mcp_app_views_rev),
      environmentRev: asString(row.environment_rev),
      pluginSettingsRev: asString(row.plugin_settings_rev),
    };
    const wakeCommentSkillMentions = Number(row.wake_comment_skill_mentions ?? 0);
    const issueHasSkillMentions = syntheticIssueMissing ? false : asBooleanFailClosed(row.issue_has_skill_mentions);
    const hasIssueProfileBindings = asBooleanFailClosed(row.has_issue_profile_bindings);
    const hasIssueMcpGateways = asBooleanFailClosed(row.has_issue_mcp_gateways);
    const hasIssueChatConversation = asBooleanFailClosed(row.has_issue_chat_conversation);
    const hasIssueScopedToolPolicies = asBooleanFailClosed(row.has_issue_scoped_tool_policies);
    const syntheticAgentScopedIssueConfigRev = `${syntheticProjectId ?? ""}:standard:${params.agentId}:${params.prewarmOriginKind ?? "manual"}:d41d8cd98f00b204e9800998ecf8427e`;
    const issueSnapshotOverrides: WarmTurnIssueSnapshotOverrides = {
      agentScopedIssueConfigRev: syntheticIssueMissing
        ? syntheticAgentScopedIssueConfigRev
        : asString(row.agent_scoped_issue_config_rev),
      issueHasSkillMentions,
      hasIssueProfileBindings,
      hasIssueMcpGateways,
      hasIssueChatConversation,
      hasIssueScopedToolPolicies,
      hasAny:
        issueHasSkillMentions ||
        hasIssueProfileBindings ||
        hasIssueMcpGateways ||
        hasIssueChatConversation ||
        hasIssueScopedToolPolicies,
    };
    return {
      ok: true,
      fingerprint,
      watermarks,
      wakeCommentSkillMentions: Number.isFinite(wakeCommentSkillMentions) ? wakeCommentSkillMentions : 1,
      issueSnapshotOverrides,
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
