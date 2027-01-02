import { serverEnvironmentForRuns } from "@paperclipai/adapter-utils/host-process-policy";
import { managedAiHomeEnvironment } from "@paperclipai/adapter-utils/managed-ai-runtime-env";
export { managedAiSessionFingerprintConfig } from "@paperclipai/adapter-utils/managed-ai-runtime-env";
import { environmentTaskResultSchema } from "@paperclipai/plugin-sdk";
import type { ManagedAiCredentialWritebackBinding } from "./managed-ai-credential-writeback.js";
import { OPENROUTER_ATTRIBUTION_HEADERS, isOpenRouterUrl, openRouterClaudeHeaders } from "@paperclipai/shared/openrouter-attribution";
import { createHash, randomUUID } from "node:crypto";
import { HttpError, unprocessable } from "../errors.js";
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import {
  type Db,
  agents,
  aiProviderDefaults,
  aiSubscriptionConnections,
  aiSubscriptions,
  companies,
  companyMemberships,
  companySecretVersions,
  companySecrets,
  connectionGrantMembers,
  connectionGrants,
  environmentLeases,
  heartbeatRuns,
  teamMembers,
  teams,
  toolConnectionInstalls,
  toolConnections,
} from "@paperclipai/db";
import {
  AI_CONNECTION_CAPABILITIES,
  aiConnectionMetadataSchema,
  aiRoutingBaseUrl,
  aiRoutingHarness,
  isToolConnectionAttentionHealth,
  parseMicrosoftFoundryProjectEndpoint,
  resolveAwsAgentCoreRegionEndpoints,
  supportsYouComInference,
  type AiConnectionBinding,
} from "@paperclipai/shared";
import { managedProviderRouting } from "./ai-provider-routing.js";
import { isPaidAiBillingMethod } from "./ai-billing-policy.js";
import { resolveOpenCodeModelLimits } from "./opencode-model-limits.js";
import { resolveOpenRouterModelLimits } from "./openrouter-models.js";
import { aiConnectionService } from "./ai-connections.js";
import { subscriptionService } from "./subscriptions.js";
import { refreshSubscriptionConnection } from "./subscription-refresh.js";
import { secretService } from "./secrets.js";
import { decideCodexAuthMerge, withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import { WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE } from "@paperclipai/adapter-utils/workspace-restore-merge";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { runAdapterExecutionTargetProcess } from "@paperclipai/adapter-utils/execution-target";
import { decideGrokAuthMerge } from "@paperclipai/adapter-grok-local/server";
import { NativeEnvironmentProbeCleanupError, sanitizeAntigravityCredential } from "../vendor/paperclip-runner/index.js";
import { readLocalAiCredentialFile } from "./local-ai-credential-file.js";
import { prepareAntigravityCredentialWriteback } from "./native-runtime/antigravity-runner-credentials.js";
import { quotaCredentialHash, quotaCredentialRecovery, RetiredCredentialRecoveryError } from "./quota-credential-recovery.js";
import { bindRetainedAiCredentialHome, reconcileRetainedAiCleanup, retainAiCredentialCleanup } from "./retained-ai-credential-cleanup.js";
import { ManagedProjectAuthCheckUnavailableError } from "./managed-project-auth-check-unavailable-error.js";
import type { ManagedAiRuntimeCleanupOptions } from "./plugin-ai-lease-handover.js";
import {
  cacheInvalidationBus,
  installDrizzleTableSettlementHooks,
} from "./cache-invalidation-bus.js";
import {
  actorHasTeamMembershipSql,
  safeTeamUuidSql,
} from "./authorization-read-scope.js";
import {
  defaultEntraTokenCache,
  EntraTokenError,
  isLoopbackFoundryEndpointAllowedForTest,
  FOUNDRY_INFERENCE_TOKEN_SCOPE,
  hashSecretForTokenCache,
  resolvePublicPaperclipBaseUrl,
  startFoundryEntraInferenceProxy,
  type EntraTokenCache,
} from "./microsoft-foundry/index.js";
import {
  AwsStsCredentialError,
  defaultAwsStsCredentialCache,
  hashAwsCredentialForCache,
  startAwsBedrockInferenceProxy,
  type AwsStsCredentialCache,
} from "./aws-agentcore/sts-credential-cache.js";

export function isAiConnectionBusy(error: unknown): error is HttpError {
  return error instanceof HttpError && error.status === 422 &&
    (error.details as { code?: unknown } | undefined)?.code === "ai_connection_busy";
}

/** A real conflict between the agent's AI connection and its project or arguments. */
export function isAiConnectionIncompatible(error: unknown): error is HttpError {
  return error instanceof HttpError && error.status === 422 &&
    (error.details as { code?: unknown } | undefined)?.code === "ai_connection_incompatible";
}

export { ManagedProjectAuthCheckUnavailableError } from "./managed-project-auth-check-unavailable-error.js";

function projectAuthConflict(files: string[]) {
  return unprocessable(
    `This agent's managed AI connection conflicts with project authentication settings in ${files.join(" or ")}. Remove the API key, token or apiKeyHelper settings from that project file, or choose a different AI connection for this agent.`,
    { code: "ai_connection_incompatible" },
  );
}

// Blank values intentionally override inherited credentials in CLI child environments.
export const AI_AUTH_ENV_KEYS = [
  "COPILOT_GITHUB_TOKEN",
  "PAPERCLIP_AI_PROVIDER_KEY", "PAPERCLIP_AI_PROVIDER_URL", "PAPERCLIP_AI_PROVIDER_AUTH", "PAPERCLIP_AI_PROVIDER_OPENROUTER", "PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW", "PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT", "PAPERCLIP_CODEX_PROVIDERS",
  "PAPERCLIP_AI_PROXY_BASE_URL", "PAPERCLIP_AI_PROXY_TOKEN",
  "PAPERCLIP_OPENROUTER_PROXY_URL", "PAPERCLIP_OPENROUTER_PROXY_TOKEN",
  "GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_BASE_URL", "GOOGLE_GENAI_USE_VERTEXAI",
  "GEMINI_HOME", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_ACCESS_TOKEN", "PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET",
  "HERMES_HOME", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_ROLE_ARN", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL",

  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "OPENROUTER_API_KEY",
  "BOUNDLESS_API_KEY",
  "YDC_API_KEY",
  "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT",
  "XAI_API_KEY",
  "GROK_API_KEY",
  "GROQ_API_KEY",
  "OPENCODE_API_KEY",
  "CODEX_HOME",
  "GROK_HOME",
  "CLAUDE_CONFIG_DIR",
  "OPENCODE_AUTH_JSON",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "PAPERCLIP_OPENCODE_PROVIDERS",
  "PAPERCLIP_PI_PROVIDERS",
  "ANTHROPIC_BASE_URL",
  "OPENAI_BASE_URL",
  "XAI_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;
export function stripAiAuthBindings(env: unknown): Record<string, unknown> {
  const result = {
    ...(env && typeof env === "object" ? (env as Record<string, unknown>) : {}),
  };
  for (const key of AI_AUTH_ENV_KEYS)
    if (
      ![
        "ANTHROPIC_BASE_URL",
        "OPENAI_BASE_URL",
        "XAI_BASE_URL",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
        "PAPERCLIP_OPENCODE_PROVIDERS",
      ].includes(key)
    )
      delete result[key];
  return result;
}
const AGENT_MODEL_ENV_KEYS = ["CLAUDE_CODE_SUBAGENT_MODEL"] as const;
export function agentModelDefaults(env: unknown): Record<string, unknown> {
  if (!env || typeof env !== "object") return {};
  const source = env as Record<string, unknown>;
  return Object.fromEntries(
    AGENT_MODEL_ENV_KEYS.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]),
  );
}

export async function assertManagedAiProjectAuth(
  config: Record<string, unknown>,
  provider: AiConnectionBinding["provider"],
  target?: AdapterExecutionTarget | null,
  options: { deferRunnerTaskCapabilityCheck?: boolean } = {},
) {
  const extraArgs = [
    ...(Array.isArray(config.extraArgs) ? config.extraArgs : []),
    ...(Array.isArray(config.args) ? config.args : []),
  ];
  if (
    extraArgs.some(
      (arg) =>
        typeof arg === "string" &&
        /^(--config|-c|--settings|--setting-sources|--api-key|--auth-token)(=|$)/.test(
          arg,
        ),
    )
  ) {
    throw unprocessable(
      "Remove authentication/configuration overrides before selecting a managed AI connection",
      { code: "ai_connection_incompatible" },
    );
  }
  const files =
    provider === "anthropic"
      ? [".claude/settings.json", ".claude/settings.local.json"]
      : provider === "openai"
        ? [".codex/config.toml"]
        : [];
  if (!files.length) return;
  const pattern =
    "apiKeyHelper|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|model_provider[[:space:]]*=|env_key[[:space:]]*=|experimental_bearer_token|cli_auth_credentials_store";
  if (target?.kind === "remote" && target.transport === "sandbox" && target.runnerTask && files.length) {
    const routing = config.managedAiRouting as { kind?: unknown } | undefined;
    if (routing?.kind === "youcom-inference" &&
        !supportsYouComInference(aiRoutingHarness("paperclip_runner", config.provider, config.acpxAgent), true)) {
      throw unprocessable("You.com requires OpenCode in this plugin environment. Select OpenCode or change the environment.",
        { code: "ai_connection_incompatible" });
    }
    if (options.deferRunnerTaskCapabilityCheck) return;
    const description = environmentTaskResultSchema.parse(await target.runnerTask({ kind: "describe" }));
    if (description.kind !== "description" || description.projectAuthCheckVersion !== 1) {
      throw unprocessable("The plugin environment cannot validate managed project authentication", { code: "ai_connection_incompatible" });
    }
    // The process owner checks the exact prepared configuration before it can submit credentials.
    return;
  }
  if (target?.kind === "remote" && files.length) {
    // Only inspect for conflicting keys; never return configuration or credential values.
    const result = await runAdapterExecutionTargetProcess(
      `ai-auth-check-${Date.now()}`,
      target,
      "sh",
      [
        "-c",
        `
directory=$1; pattern=$2; shift 2
while :; do
  for relative in "$@"; do
    file="$directory/$relative"
    if test -f "$file"; then
      if test "$relative" = ".codex/config.toml"; then
        awk -v pattern="$pattern" '
          /^[[:space:]]*#/ { next }
          $0 ~ pattern { found=1 }
          END { if (found) exit 42 }
        ' "$file"
        result=$?
        if test "$result" -eq 42; then exit 42; fi
        if test "$result" -ne 0; then exit 43; fi
      else
        grep -Eq "$pattern" "$file"
        result=$?
        if test "$result" -eq 0; then exit 42; fi
        if test "$result" -ne 1; then exit 43; fi
      fi
    fi
  done
  parent=$(dirname "$directory")
  if test "$parent" = "$directory"; then break; fi
  directory=$parent
done`,
        "ai-auth-check",
        target.remoteCwd,
        pattern,
        ...files,
      ],
      {
        cwd: target.remoteCwd,
        env: {},
        timeoutSec: 15,
        graceSec: 1,
        onLog: async () => {},
      },
    );
    if (result.exitCode === 42) throw projectAuthConflict(files);
    // The check fails closed, but an unfinished check is not a found conflict.
    if (result.exitCode !== 0)
      throw new ManagedProjectAuthCheckUnavailableError(
        result.timedOut ? "timed out" : `exit ${result.exitCode ?? result.signal ?? "unknown"}`,
      );
    return;
  }
  const directories: string[] = [];
  let directory =
    typeof config.cwd === "string" ? path.resolve(config.cwd) : process.cwd();
  for (;;) {
    directories.push(directory);
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  const checks = directories.flatMap((dir) =>
    files.map((relative) => ({
      relative,
      promise: readFile(path.join(dir, relative), "utf8").then(
        (content) => ({ status: "ok" as const, content }),
        (error: NodeJS.ErrnoException) =>
          error.code === "ENOENT"
            ? { status: "missing" as const }
            : { status: "error" as const, error },
      ),
    })),
  );
  const results = await Promise.all(checks.map((check) => check.promise));
  for (let i = 0; i < results.length; i += 1) {
    const result = results[i]!;
    if (result.status === "missing") continue;
    if (result.status === "error") throw result.error;
    const relative = checks[i]!.relative;
    const inspected = relative === ".codex/config.toml"
      ? result.content.split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).join("\n")
      : result.content;
    if (
      /apiKeyHelper|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|model_provider\s*=|env_key\s*=|experimental_bearer_token|cli_auth_credentials_store/.test(
        inspected,
      )
    ) {
      throw projectAuthConflict([relative]);
    }
  }
}

const MAX_CACHED_MANAGED_AI_CREDENTIALS = 256;
const MANAGED_AI_CREDENTIAL_CACHE_TTL_MS = 60_000;

type ManagedAiSelection = Awaited<ReturnType<ReturnType<typeof aiConnectionService>["select"]>>;

interface CachedManagedAiCredentialEntry {
  selection: ManagedAiSelection;
  credentialRef: { secretId: string; versionSelector?: "latest" | number } | undefined;
  noAuth: boolean;
  value: string;
  freshness: { epoch: number; version: number } | undefined;
  aiBillingPolicy: string;
  connectionUpdatedAtIso: string;
  grantUpdatedAtIso: string;
  subscriptionId?: string;
  cachedAtMs: number;
}

const cachedManagedAiCredentialsByDb = new WeakMap<object, Map<string, CachedManagedAiCredentialEntry>>();
const allManagedAiCredentialCaches = new Set<Map<string, CachedManagedAiCredentialEntry>>();
const managedAiCredentialHookedDbs = new WeakSet<object>();
let managedAiCredentialCacheGeneration = 0;

const MANAGED_AI_CREDENTIAL_WATCHED_TABLES: ReadonlySet<unknown> = new Set([
  agents,
  aiProviderDefaults,
  aiSubscriptionConnections,
  aiSubscriptions,
  companies,
  companyMemberships,
  companySecretVersions,
  companySecrets,
  connectionGrantMembers,
  connectionGrants,
  teamMembers,
  teams,
  toolConnectionInstalls,
  toolConnections,
]);

function evictManagedAiCredentialCaches(companyId?: string) {
  managedAiCredentialCacheGeneration += 1;
  for (const map of allManagedAiCredentialCaches) {
    if (!companyId) {
      map.clear();
      continue;
    }
    const prefix = `${companyId}:`;
    for (const key of map.keys()) {
      if (key.startsWith(prefix)) {
        map.delete(key);
      }
    }
  }
}

for (const scope of ["tool_connections", "company_secrets", "company_memberships"] as const) {
  cacheInvalidationBus.subscribe(scope, (event) => {
    evictManagedAiCredentialCaches(event.companyId);
  });
}

function isRealManagedAiCacheDbHandle(db: Db): boolean {
  return Boolean(
    db &&
      typeof db === "object" &&
      typeof (db as { select?: unknown }).select === "function" &&
      typeof (db as { transaction?: unknown }).transaction === "function" &&
      typeof (db as { execute?: unknown }).execute === "function",
  );
}

function managedAiCredentialCacheMap(db: Db): Map<string, CachedManagedAiCredentialEntry> {
  let map = cachedManagedAiCredentialsByDb.get(db);
  if (!map) {
    map = new Map();
    cachedManagedAiCredentialsByDb.set(db, map);
    allManagedAiCredentialCaches.add(map);
    installDrizzleTableSettlementHooks(db, {
      hookedDbs: managedAiCredentialHookedDbs,
      watchedTables: MANAGED_AI_CREDENTIAL_WATCHED_TABLES,
      shouldIgnoreMutation: ({ method, table, payload }) => {
        if (table === agents && method === "update" && payload && typeof payload === "object") {
          const record = payload as Record<string, unknown>;
          return (
            !("runtimeConfig" in record) &&
            !("adapterConfig" in record) &&
            !("lifecycleState" in record) &&
            record.status !== "terminated"
          );
        }
        if (table === companies && method === "update" && payload && typeof payload === "object") {
          const record = payload as Record<string, unknown>;
          return !("aiBillingPolicy" in record) && !("status" in record);
        }
        return false;
      },
      onSettled: ({ companyId }) => {
        evictManagedAiCredentialCaches(companyId);
      },
    });
  }
  return map;
}

function rememberManagedAiCredentialCacheEntry(
  db: Db,
  key: string,
  entry: CachedManagedAiCredentialEntry,
  expectedGeneration: number,
) {
  if (managedAiCredentialCacheGeneration !== expectedGeneration) return;
  const map = managedAiCredentialCacheMap(db);
  map.delete(key);
  while (map.size >= MAX_CACHED_MANAGED_AI_CREDENTIALS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, entry);
}

function isSelectionAllowedByAiBillingPolicy(
  selection: ManagedAiSelection,
  policy: string | null | undefined,
): boolean {
  if (policy !== "subscription_only") return true;
  const parsed = aiConnectionMetadataSchema.safeParse(selection.connection.config.ai);
  if (!parsed.success) return false;
  return !isPaidAiBillingMethod({
    method: parsed.data.method,
    provider: parsed.data.provider,
    routing: parsed.data.routing,
    usePaidCredits: parsed.data.usePaidCredits,
  });
}

async function verifyCachedManagedAiCredentialEntry(
  db: Db,
  input: {
    companyId: string;
    agentId: string;
    responsibleUserId: string | null;
    binding: AiConnectionBinding;
  },
  cached: CachedManagedAiCredentialEntry,
): Promise<boolean> {
  if (Date.now() - cached.cachedAtMs > MANAGED_AI_CREDENTIAL_CACHE_TTL_MS) {
    return false;
  }
  if (cached.selection.attribution.method === "subscription") {
    const pendingRecovery = await quotaCredentialRecovery(
      input.companyId,
      cached.selection.grant.id,
    )
      .read()
      .catch(() => ({ pending: true }));
    if (pendingRecovery !== null) return false;
  }
  const checkResponsibleDefault =
    cached.selection.attribution.mode === "responsible_user" &&
    Boolean(input.responsibleUserId);
  const ownerUserId =
    cached.selection.grant.kind === "user"
      ? cached.selection.grant.subjectUserId
      : null;

  if (cached.credentialRef) {
    const responsibleUserIdForSql = input.responsibleUserId ?? "";
    const rows = await db.execute<{
      grant_updated_at: Date | string;
      conn_updated_at: Date | string;
      billing_policy: string | null;
      epoch: number;
      version: number;
      user_member_ok: boolean;
      owner_member_ok: boolean;
      default_ok: boolean;
      user_audience_ok: boolean;
      agent_audience_ok: boolean;
      install_ok: boolean;
    }>(sql`
      SELECT
        cg.updated_at AS grant_updated_at,
        tc.updated_at AS conn_updated_at,
        coalesce((SELECT c.ai_billing_policy FROM ${companies} c WHERE c.id = ${input.companyId}::uuid LIMIT 1), 'allow_paid') AS billing_policy,
        cs.ai_session_epoch AS epoch,
        cs.latest_version AS version,
        ${
          input.responsibleUserId
            ? sql`EXISTS (
                SELECT 1 FROM ${companyMemberships} cm
                WHERE cm.company_id = ${input.companyId}::uuid
                  AND cm.principal_type = 'user'
                  AND cm.principal_id = ${input.responsibleUserId}
                  AND cm.status = 'active'
              )`
            : sql`false`
        } AS user_member_ok,
        ${
          ownerUserId && ownerUserId !== input.responsibleUserId
            ? sql`EXISTS (
                SELECT 1 FROM ${companyMemberships} cm
                WHERE cm.company_id = ${input.companyId}::uuid
                  AND cm.principal_type = 'user'
                  AND cm.principal_id = ${ownerUserId}
                  AND cm.status = 'active'
              )`
            : sql`true`
        } AS owner_member_ok,
        ${
          checkResponsibleDefault
            ? sql`coalesce((
                SELECT apd.grant_id = ${cached.selection.grant.id}::uuid
                FROM ${aiProviderDefaults} apd
                WHERE apd.company_id = ${input.companyId}::uuid
                  AND apd.user_id = ${input.responsibleUserId!}
                  AND apd.provider = ${input.binding.provider}
                LIMIT 1
              ), false)`
            : sql`true`
        } AS default_ok,
        ${
          input.responsibleUserId
            ? sql`CASE
                WHEN cg.kind = 'user' THEN cg.subject_user_id = ${responsibleUserIdForSql}
                WHEN cg.kind = 'team' THEN cg.subject_team_id IS NOT NULL AND ${actorHasTeamMembershipSql({
                  companyIdColumn: sql`cg.company_id`,
                  teamIdColumn: sql`cg.subject_team_id`,
                  subjectType: "user",
                  subjectId: responsibleUserIdForSql,
                })}
                WHEN cg.kind = 'organization' THEN (
                  NOT EXISTS (
                    SELECT 1 FROM ${connectionGrantMembers} cgm
                    WHERE cgm.company_id = cg.company_id
                      AND cgm.grant_id = cg.id
                  )
                  OR EXISTS (
                    SELECT 1 FROM ${connectionGrantMembers} cgm
                    WHERE cgm.company_id = cg.company_id
                      AND cgm.grant_id = cg.id
                      AND (
                        (cgm.subject_type = 'user' AND cgm.subject_id = ${responsibleUserIdForSql})
                        OR (
                          cgm.subject_type = 'team'
                          AND ${actorHasTeamMembershipSql({
                            companyIdColumn: sql`cg.company_id`,
                            teamIdColumn: safeTeamUuidSql(sql`cgm.subject_id`),
                            subjectType: "user",
                            subjectId: responsibleUserIdForSql,
                          })}
                        )
                      )
                  )
                )
                ELSE false
              END`
            : sql`false`
        } AS user_audience_ok,
        CASE
          WHEN cg.kind = 'team' THEN cg.subject_team_id IS NOT NULL AND ${actorHasTeamMembershipSql({
            companyIdColumn: sql`cg.company_id`,
            teamIdColumn: sql`cg.subject_team_id`,
            subjectType: "agent",
            subjectId: input.agentId,
          })}
          WHEN NOT EXISTS (
            SELECT 1 FROM ${connectionGrantMembers} cgm
            WHERE cgm.company_id = cg.company_id
              AND cgm.grant_id = cg.id
              AND cgm.subject_type IN ('agent', 'team')
          ) THEN true
          ELSE EXISTS (
            SELECT 1 FROM ${connectionGrantMembers} cgm
            WHERE cgm.company_id = cg.company_id
              AND cgm.grant_id = cg.id
              AND (
                (cgm.subject_type = 'agent' AND cgm.subject_id = ${input.agentId})
                OR (
                  cgm.subject_type = 'team'
                  AND ${actorHasTeamMembershipSql({
                    companyIdColumn: sql`cg.company_id`,
                    teamIdColumn: safeTeamUuidSql(sql`cgm.subject_id`),
                    subjectType: "agent",
                    subjectId: input.agentId,
                  })}
                )
              )
          )
        END AS agent_audience_ok,
        EXISTS (
          SELECT 1 FROM ${toolConnectionInstalls} tci
          WHERE tci.company_id = cg.company_id
            AND tci.connection_id = tc.id
            AND (
              (tci.target_type = 'company' AND tci.target_id = ${input.companyId})
              OR (tci.target_type = 'agent' AND tci.target_id = ${input.agentId})
              OR (
                tci.target_type = 'team'
                AND ${actorHasTeamMembershipSql({
                  companyIdColumn: sql`cg.company_id`,
                  teamIdColumn: safeTeamUuidSql(sql`tci.target_id`),
                  subjectType: "agent",
                  subjectId: input.agentId,
                })}
              )
            )
        ) AS install_ok
      FROM ${connectionGrants} cg
      INNER JOIN ${toolConnections} tc
        ON tc.company_id = cg.company_id
       AND tc.id = cg.connection_id
      INNER JOIN ${companySecrets} cs
        ON cs.company_id = cg.company_id
       AND cs.id = ${cached.credentialRef.secretId}::uuid
      WHERE cg.company_id = ${input.companyId}::uuid
        AND cg.id = ${cached.selection.grant.id}::uuid
        AND cg.status = 'active'
        AND tc.id = ${cached.selection.connection.id}::uuid
        AND tc.enabled = true
        AND tc.status = 'active'
        AND tc.health_status = ${cached.selection.connection.healthStatus}
      FOR SHARE OF cs
    `);
    const row = rows[0];
    if (!row || !cached.freshness) return false;
    const grantIso =
      row.grant_updated_at instanceof Date
        ? row.grant_updated_at.toISOString()
        : new Date(String(row.grant_updated_at)).toISOString();
    const connIso =
      row.conn_updated_at instanceof Date
        ? row.conn_updated_at.toISOString()
        : new Date(String(row.conn_updated_at)).toISOString();
    return (
      row.user_member_ok === true &&
      row.owner_member_ok === true &&
      row.default_ok === true &&
      row.user_audience_ok === true &&
      row.agent_audience_ok === true &&
      row.install_ok === true &&
      isSelectionAllowedByAiBillingPolicy(cached.selection, row.billing_policy) &&
      (row.billing_policy === "subscription_only" ? "subscription_only" : "allow_paid") ===
        cached.aiBillingPolicy &&
      grantIso === cached.grantUpdatedAtIso &&
      connIso === cached.connectionUpdatedAtIso &&
      Number(row.epoch) === cached.freshness.epoch &&
      Number(row.version) === cached.freshness.version
    );
  }

  return false;
}

export async function prepareManagedAiRuntime(
  db: Db,
  input: {
    companyId: string;
    agentId: string;
    responsibleUserId: string | null;
    adapterType: string;
    binding: AiConnectionBinding;
    allowUninstalledPersonal?: boolean;
    allowUninstalledShared?: boolean;
    allowLegacyValidation?: boolean;
    pluginWorkerManager?: PluginWorkerManager;
    foundryTokenCache?: EntraTokenCache;
    foundryProxyUpstreamFetch?: typeof fetch;
    awsStsCredentialCache?: AwsStsCredentialCache;
    awsProxyUpstreamFetch?: typeof fetch;
    executionTarget?: AdapterExecutionTarget | null;
    isRemoteTarget?: boolean;
    runId?: string | null;
    skipModelLimitFetch?: boolean;
    config: Record<string, unknown>;
  },
) {
  const configuredEnv =
    input.config.env && typeof input.config.env === "object"
      ? (input.config.env as Record<string, unknown>)
      : {};
  for (const key of [
    "ANTHROPIC_BASE_URL",
    "OPENAI_BASE_URL",
    "XAI_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "PAPERCLIP_OPENCODE_PROVIDERS",
    "PAPERCLIP_AI_PROVIDER_URL", "PAPERCLIP_AI_PROVIDER_AUTH", "PAPERCLIP_AI_PROVIDER_OPENROUTER", "PAPERCLIP_CODEX_PROVIDERS", "PAPERCLIP_PI_PROVIDERS", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "GOOGLE_GEMINI_BASE_URL", "ANTHROPIC_BEDROCK_BASE_URL",
  ]) {
    if (configuredEnv[key])
      throw unprocessable(
        "The configured provider routing is incompatible with this AI connection",
        { code: "ai_connection_incompatible" },
      );
  }
  const harness = aiRoutingHarness(input.adapterType, input.config.provider, input.config.acpxAgent);
  const service = aiConnectionService(db);
  const projectAuthProvider =
    harness === "claude_local" ? "anthropic" : harness === "codex_local" ? "openai" : input.binding.provider;
  const canUseCredentialCache =
    isRealManagedAiCacheDbHandle(db) &&
    !("mock" in service.select) &&
    !("mock" in service.runtimeCredential) &&
    !input.allowUninstalledPersonal &&
    !input.allowUninstalledShared &&
    !input.allowLegacyValidation;
  const credentialCacheKey = canUseCredentialCache
    ? `${input.companyId}:${JSON.stringify([
        input.agentId,
        input.responsibleUserId ?? null,
        input.adapterType,
        input.binding,
        input.config.model ?? null,
        input.config.provider ?? null,
        input.config.acpxAgent ?? null,
      ])}`
    : "";
  const cachedEntry = canUseCredentialCache
    ? managedAiCredentialCacheMap(db).get(credentialCacheKey)
    : undefined;
  let cacheGenerationBeforeRead = canUseCredentialCache ? managedAiCredentialCacheGeneration : 0;
  let verifiedCachedEntry: CachedManagedAiCredentialEntry | undefined;
  let selection: ManagedAiSelection;
  if (cachedEntry) {
    const [projectAuthResult, cacheVerifyResult] = await Promise.allSettled([
      assertManagedAiProjectAuth(input.config, projectAuthProvider),
      verifyCachedManagedAiCredentialEntry(db, input, cachedEntry),
    ]);
    if (projectAuthResult.status === "rejected") throw projectAuthResult.reason;
    if (cacheVerifyResult.status === "fulfilled" && cacheVerifyResult.value) {
      verifiedCachedEntry = cachedEntry;
      selection = cachedEntry.selection;
    } else {
      managedAiCredentialCacheMap(db).delete(credentialCacheKey);
      cacheGenerationBeforeRead = canUseCredentialCache ? managedAiCredentialCacheGeneration : 0;
      selection = await service.select({
        ...input,
        userId: input.responsibleUserId,
        model: input.config.model,
        runnerProvider: input.config.provider,
        acpxAgent: input.config.acpxAgent,
        allowPersonalDefaultFallback: !input.allowUninstalledPersonal && !input.allowUninstalledShared,
      });
    }
  } else {
    const [projectAuthResult, selectionResult] = await Promise.allSettled([
      assertManagedAiProjectAuth(input.config, projectAuthProvider),
      service.select({
        ...input,
        userId: input.responsibleUserId,
        model: input.config.model,
        runnerProvider: input.config.provider,
        acpxAgent: input.config.acpxAgent,
        allowPersonalDefaultFallback: !input.allowUninstalledPersonal && !input.allowUninstalledShared,
      }),
    ]);
    if (projectAuthResult.status === "rejected") throw projectAuthResult.reason;
    if (selectionResult.status === "rejected") throw selectionResult.reason;
    selection = selectionResult.value;
  }
  const retainedCleanupScope = { companyId: input.companyId, accountKey: selection.grant.id };
  void reconcileRetainedAiCleanup(retainedCleanupScope).catch(() => undefined);
  const subscriptionFile =
    selection.attribution.method === "subscription" &&
    input.binding.provider !== "anthropic";
  let home: string | undefined;
  let releaseCredentialHome: (() => void) | undefined;
  let releasePluginAi: (() => Promise<void>) | undefined;
  let releaseFoundryProxy: (() => Promise<void>) | undefined;
  try {
    const credentialRef = selection.grant.credentialSecretRefs.find((ref) => ref.configPath === "ai.credential");
    const routing = aiConnectionMetadataSchema.parse(selection.connection.config.ai).routing;
    const isPluginManaged = routing?.kind === "plugin";
    const noAuth = routing?.auth === "none";
    if (!noAuth && !isPluginManaged && !credentialRef) throw unprocessable("The selected AI credential is unavailable");
    const checkResponsibleDefault = selection.attribution.mode === "responsible_user" && Boolean(input.responsibleUserId);
    const readFreshness = async () => {
      if (!credentialRef) return undefined;
      // The share lock waits behind a rotating writer, so the read after
      // resolution sees a concurrent rotation instead of the pre-rotation
      // version. A lock takes no new row version and aborts no admission.
      const fromQuery = db
        .select({
          refs: connectionGrants.credentialSecretRefs,
          status: connectionGrants.status,
          epoch: companySecrets.aiSessionEpoch,
          version: companySecrets.latestVersion,
          ...(checkResponsibleDefault ? { defaultGrantId: aiProviderDefaults.grantId } : {}),
        })
        .from(connectionGrants);
      if (typeof (fromQuery as { innerJoin?: unknown }).innerJoin === "function") {
        const joinedQuery = fromQuery.innerJoin(
          companySecrets,
          and(
            eq(companySecrets.companyId, connectionGrants.companyId),
            eq(companySecrets.id, credentialRef.secretId),
          ),
        );
        const queryWithDefault = checkResponsibleDefault
          ? joinedQuery.leftJoin(
              aiProviderDefaults,
              and(
                eq(aiProviderDefaults.companyId, connectionGrants.companyId),
                eq(aiProviderDefaults.userId, input.responsibleUserId!),
                eq(aiProviderDefaults.provider, input.binding.provider),
              ),
            )
          : joinedQuery;
        const [row] = await queryWithDefault
          .where(
            and(
              eq(connectionGrants.companyId, input.companyId),
              eq(connectionGrants.id, selection.grant.id),
            ),
          )
          .for("share", { of: companySecrets });
        if (checkResponsibleDefault && row && row.defaultGrantId !== selection.grant.id) {
          throw unprocessable("The selected default changed. Retry this execution.");
        }
        if (!row || row.status !== "active") return undefined;
        const currentRef = row.refs.find((ref) => ref.configPath === "ai.credential");
        if (currentRef?.secretId !== credentialRef.secretId || currentRef.versionSelector !== credentialRef.versionSelector) {
          return undefined;
        }
        return { epoch: row.epoch, version: row.version };
      }
      const [currentGrant] = await db
        .select({ refs: connectionGrants.credentialSecretRefs, status: connectionGrants.status })
        .from(connectionGrants)
        .where(and(eq(connectionGrants.companyId, input.companyId), eq(connectionGrants.id, selection.grant.id)));
      const currentRef = currentGrant?.refs.find((ref) => ref.configPath === "ai.credential");
      if (currentGrant?.status !== "active" || currentRef?.secretId !== credentialRef.secretId || currentRef.versionSelector !== credentialRef.versionSelector) {
        return undefined;
      }
      return (
        await db
          .select({ epoch: companySecrets.aiSessionEpoch, version: companySecrets.latestVersion })
          .from(companySecrets)
          .where(and(eq(companySecrets.companyId, input.companyId), eq(companySecrets.id, credentialRef.secretId)))
          .for("share")
      )[0];
    };
    const preparedPluginAi = isPluginManaged
      ? await (async () => {
          if (!routing?.pluginKey || routing.protocol === "bedrock") {
            throw unprocessable("This plugin AI connection is missing its provider configuration.");
          }
          const { aiProviderPluginService } = await import("./ai-provider-plugin.js");
          return aiProviderPluginService(db, input.pluginWorkerManager).prepareRuntime(routing.pluginKey, {
            companyId: input.companyId,
            connectionId: selection.connection.id,
            grantId: selection.grant.id,
            agentId: input.agentId,
            ...(typeof input.config.model === "string" && input.config.model.trim() ? { model: input.config.model.trim() } : {}),
            protocol: routing.protocol,
            isProbe: Boolean(input.allowUninstalledPersonal || input.allowUninstalledShared),
          });
        })()
      : undefined;
    releasePluginAi = preparedPluginAi?.release;
    if (preparedPluginAi) {
      // Re-verify live connection/grant/install authorization after the async
      // worker mint so a revocation completed during prepareAiProviderRuntime
      // never loses to an in-flight credential mint.
      let recheckedSelection: Awaited<ReturnType<typeof service.select>>;
      try {
        recheckedSelection = await service.select({
          ...input,
          userId: input.responsibleUserId,
          model: input.config.model,
          runnerProvider: input.config.provider,
          acpxAgent: input.config.acpxAgent,
        });
      } catch (recheckError) {
        await releasePluginAi?.();
        throw recheckError;
      }
      if (
        recheckedSelection.connection.id !== selection.connection.id
        || recheckedSelection.grant.id !== selection.grant.id
      ) {
        await releasePluginAi?.();
        throw unprocessable("The selected AI connection changed during preparation; retry this execution.");
      }
    }
    const { value, freshness } = await (async () => {
      if (verifiedCachedEntry) {
        return { value: verifiedCachedEntry.value, freshness: verifiedCachedEntry.freshness };
      }
      if (preparedPluginAi) {
        return { value: preparedPluginAi.apiKey, freshness: undefined };
      }
      if (noAuth) {
        if (checkResponsibleDefault) {
          const [currentDefault] = await db
            .select({ grantId: aiProviderDefaults.grantId })
            .from(aiProviderDefaults)
            .where(
              and(
                eq(aiProviderDefaults.companyId, input.companyId),
                eq(aiProviderDefaults.userId, input.responsibleUserId!),
                eq(aiProviderDefaults.provider, input.binding.provider),
              ),
            )
            .limit(1);
          if (currentDefault?.grantId !== selection.grant.id) {
            throw unprocessable("The selected default changed. Retry this execution.");
          }
        }
        return { value: "", freshness: undefined };
      }
      // Recovering a rotated quota token can advance the secret version during
      // the first read. Re-read the saved credential, retaining the epoch guard
      // against a concurrent reconnect or explicit rotation.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const before = await readFreshness();
        const value = await service.runtimeCredential(selection);
        const after = await readFreshness();
        if (before && after && before.version === after.version && before.epoch === after.epoch) {
          return { value, freshness: after };
        }
        if (!before || before.epoch !== after?.epoch) break;
      }
      throw unprocessable("The AI credential changed during preparation; retry this execution");
    })();
    const antigravitySubscription = harness === "antigravity_runtime" && selection.attribution.method === "subscription";
    const originalCredential = antigravitySubscription ? sanitizeAntigravityCredential(value) : value;
    home = await mkdtemp(
      path.join(
        os.tmpdir(),
        `paperclip-ai-${input.companyId}-${selection.grant.id}-`,
      ),
    );
    home = await realpath(home);
    const providerHome = path.join(home, "provider");
    await mkdir(providerHome, { mode: 0o700 });
    if (retainedCleanupScope) releaseCredentialHome = bindRetainedAiCredentialHome(providerHome, retainedCleanupScope);
    const env: Record<string, unknown> = {
      ...stripAiAuthBindings(input.config.env),
      ...Object.fromEntries(AI_AUTH_ENV_KEYS.map((key) => [key, ""])),
      ...agentModelDefaults(input.config.env),
      ...managedAiHomeEnvironment(home),
      ...(input.binding.provider === "github" ? { GH_TOKEN: "", GITHUB_TOKEN: "" } : {}),
    };
    const capability =
      AI_CONNECTION_CAPABILITIES[input.binding.provider].methods[
        selection.attribution.method
      ]!;
    const authFile = antigravitySubscription
      ? path.join(providerHome, "antigravity-acp", "acp_token.json")
      : path.join(providerHome, "auth.json");
    if (harness === "codex_local")
      await writeFile(
        path.join(providerHome, "config.toml"),
        'cli_auth_credentials_store = "file"\n',
        { mode: 0o600 },
      );
    if (!routing && subscriptionFile && !antigravitySubscription) await writeFile(authFile, value, { mode: 0o600 });
    else if (!routing && !subscriptionFile) env[capability.envKey] = value;
    if (
      !routing && input.binding.provider === "openai" && harness === "codex_local" &&
      selection.attribution.method === "api_key"
    ) {
      env.CODEX_API_KEY = value;
      await writeFile(authFile, JSON.stringify({ OPENAI_API_KEY: value }), {
        mode: 0o600,
      });
    }
    if (!routing && input.binding.provider === "openrouter" && harness === "opencode_local") {
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        provider: { openrouter: { options: { apiKey: value, headers: OPENROUTER_ATTRIBUTION_HEADERS } } },
      });
      env.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
    } else if (!routing && harness === "opencode_local" && selection.attribution.method === "api_key") {
      if (input.binding.provider === "google") {
        env.GOOGLE_GENERATIVE_AI_API_KEY = value;
      }
      env.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
    }
    if (!routing && input.binding.provider === "google" && harness === "gemini_local") {
      // Gemini headless CLI requires an explicit auth choice even with an API key.
      // Seed only the disposable connection home, never the operator's settings.
      const geminiHome = path.join(home, ".gemini");
      await mkdir(geminiHome, { mode: 0o700 });
      await writeFile(path.join(geminiHome, "settings.json"), JSON.stringify({
        selectedAuthType: "gemini-api-key",
        security: { auth: { selectedType: "gemini-api-key" } },
      }), { mode: 0o600 });
    }
    if (harness === "antigravity_runtime") {
      // Native Antigravity reads this explicit auth selection beneath GEMINI_HOME.
      // The selected AI connection owns this disposable home, not a browser login.
      env.GEMINI_HOME = providerHome;
      const antigravityHome = path.join(providerHome, "antigravity-acp");
      await mkdir(antigravityHome, { mode: 0o700 });
      const aiMetadata = selection.connection.config?.ai as { usePaidCredits?: boolean } | undefined;
      const usePaidCredits = aiMetadata?.usePaidCredits !== false;
      await writeFile(path.join(antigravityHome, "settings.json"), JSON.stringify({
        auth: { type: antigravitySubscription ? "oauth-personal" : "gemini-api-key" },
        ...(antigravitySubscription && !usePaidCredits ? { usePaidCredits: false } : {}),
      }), { mode: 0o600 });
      if (antigravitySubscription) await writeFile(authFile, originalCredential, { mode: 0o600 });
    }
    let effectiveRouting = preparedPluginAi && routing
      ? { ...routing, baseUrl: preparedPluginAi.baseUrl }
      : routing;
    const effectiveModel = preparedPluginAi?.model
      ?? (typeof input.config.model === "string" ? input.config.model : "");
    let runtimeRoutingCredential = value;
    if (
      effectiveRouting?.kind === "microsoft-foundry" &&
      effectiveRouting.foundry?.authMode === "entra_service_principal"
    ) {
      const tokenCache = input.foundryTokenCache ?? defaultEntraTokenCache;
      const parsedFoundry = parseMicrosoftFoundryProjectEndpoint(
        effectiveRouting.foundry.projectEndpoint,
        {
          allowLoopbackHttpForTest: isLoopbackFoundryEndpointAllowedForTest(),
        },
      );
      if (!parsedFoundry) {
        throw unprocessable("Microsoft Foundry connection has an invalid project endpoint.");
      }
      const pathPrefix = harness === "claude_local" ? "/anthropic" : "/openai/v1";
      const upstreamBaseUrl =
        harness === "claude_local"
          ? `${parsedFoundry.accountOrigin}/anthropic`
          : parsedFoundry.openAiBaseUrl;
      const isRemoteTarget =
        input.isRemoteTarget ?? input.executionTarget?.kind === "remote";
      let publicServerBaseUrl: string | null = null;
      if (isRemoteTarget) {
        const serverRunEnv = await serverEnvironmentForRuns();
        const fallbackApiUrl =
          (typeof configuredEnv.PAPERCLIP_API_URL === "string" &&
            configuredEnv.PAPERCLIP_API_URL.trim()) ||
          process.env.PAPERCLIP_RUNNER_PUBLIC_URL?.trim() ||
          process.env.PUBLIC_BASE_URL?.trim() ||
          serverRunEnv.PAPERCLIP_API_URL?.trim() ||
          null;
        publicServerBaseUrl = resolvePublicPaperclipBaseUrl(fallbackApiUrl);
        if (!publicServerBaseUrl) {
          throw unprocessable(
            "Remote execution with Microsoft Foundry Entra Service Principal requires PAPERCLIP_PUBLIC_URL or PAPERCLIP_API_URL so Paperclip can renew short-lived Entra tokens during runs.",
            { code: "microsoft_foundry_remote_callback_missing" },
          );
        }
      }
      let probeLeaseId: string | null = null;
      let releaseProbeLease: (() => Promise<void>) | undefined;
      if (isRemoteTarget && !input.runId) {
        probeLeaseId = randomUUID();
        await db.insert(environmentLeases).values({
          id: probeLeaseId,
          companyId: input.companyId,
          environmentId: null,
          status: "active",
          leasePolicy: "ephemeral",
          provider: "foundry-ai-probe",
          providerLeaseId: `foundry-probe:${probeLeaseId}`,
          expiresAt: new Date(Date.now() + 5 * 60_000),
        });
        let probeLeaseDeleted = false;
        const createdProbeLeaseId = probeLeaseId;
        releaseProbeLease = async () => {
          if (probeLeaseDeleted) return;
          await db
            .delete(environmentLeases)
            .where(
              and(
                eq(environmentLeases.companyId, input.companyId),
                eq(environmentLeases.id, createdProbeLeaseId),
              ),
            );
          probeLeaseDeleted = true;
        };
        releaseFoundryProxy = releaseProbeLease;
      }
      const targetLeaseId =
        input.executionTarget?.kind === "remote" &&
        typeof input.executionTarget.leaseId === "string" &&
        input.executionTarget.leaseId.trim().length > 0
          ? input.executionTarget.leaseId.trim()
          : null;
      try {
        const foundryProxy = await startFoundryEntraInferenceProxy({
          tokenCache,
          tokenRequest: {
            companyId: input.companyId,
            connectionId: selection.connection.id,
            secretRevisionOrHash: freshness
              ? `v${freshness.version}-e${freshness.epoch}`
              : hashSecretForTokenCache(value),
            tenantId: effectiveRouting.foundry.tenantId!,
            clientId: effectiveRouting.foundry.clientId!,
            clientSecret: value,
            scope: FOUNDRY_INFERENCE_TOKEN_SCOPE,
          },
          upstreamBaseUrl,
          pathPrefix,
          isRemoteTarget,
          publicServerBaseUrl,
          remoteBinding: {
            grantId: selection.grant.id,
            secretId: credentialRef?.secretId ?? null,
            secretEpoch: freshness?.epoch ?? null,
            runId: input.runId ?? null,
            probeLeaseId,
            targetLeaseId,
          },
          upstreamFetch: input.foundryProxyUpstreamFetch,
        });
        releaseFoundryProxy = async () => {
          await foundryProxy.release();
          await releaseProbeLease?.();
        };
        runtimeRoutingCredential = foundryProxy.apiKey;
        effectiveRouting = { ...effectiveRouting, baseUrl: foundryProxy.baseUrl };
      } catch (error) {
        if (error instanceof EntraTokenError) {
          throw unprocessable(error.message, { code: error.code });
        }
        throw error;
      }
    }
    if (
      effectiveRouting?.kind === "aws-agentcore" &&
      effectiveRouting.awsAgentcore
    ) {
      const awsCfg = effectiveRouting.awsAgentcore;
      const awsEndpoints = resolveAwsAgentCoreRegionEndpoints(awsCfg.region);
      if (!awsEndpoints) {
        throw unprocessable(
          "AWS Bedrock & AgentCore connection has an invalid region.",
        );
      }
      const pathPrefix = harness === "claude_local" ? "/anthropic" : "/openai/v1";
      const isRemoteTarget =
        input.isRemoteTarget ?? input.executionTarget?.kind === "remote";
      let publicServerBaseUrl: string | null = null;
      if (isRemoteTarget) {
        const serverRunEnv = await serverEnvironmentForRuns();
        const fallbackApiUrl =
          (typeof configuredEnv.PAPERCLIP_API_URL === "string" &&
            configuredEnv.PAPERCLIP_API_URL.trim()) ||
          process.env.PAPERCLIP_RUNNER_PUBLIC_URL?.trim() ||
          process.env.PUBLIC_BASE_URL?.trim() ||
          serverRunEnv.PAPERCLIP_API_URL?.trim() ||
          null;
        publicServerBaseUrl = resolvePublicPaperclipBaseUrl(fallbackApiUrl);
        if (!publicServerBaseUrl) {
          throw unprocessable(
            "Remote execution with AWS Bedrock & AgentCore requires PAPERCLIP_PUBLIC_URL or PAPERCLIP_API_URL so Paperclip can sign short-lived SigV4 Bedrock requests.",
            { code: "aws_agentcore_remote_callback_missing" },
          );
        }
      }
      let probeLeaseId: string | null = null;
      let releaseProbeLease: (() => Promise<void>) | undefined;
      if (isRemoteTarget && !input.runId) {
        probeLeaseId = randomUUID();
        await db.insert(environmentLeases).values({
          id: probeLeaseId,
          companyId: input.companyId,
          environmentId: null,
          status: "active",
          leasePolicy: "ephemeral",
          provider: "aws-bedrock-ai-probe",
          providerLeaseId: `aws-bedrock-probe:${probeLeaseId}`,
          expiresAt: new Date(Date.now() + 5 * 60_000),
        });
        let probeLeaseDeleted = false;
        const createdProbeLeaseId = probeLeaseId;
        releaseProbeLease = async () => {
          if (probeLeaseDeleted) return;
          await db
            .delete(environmentLeases)
            .where(
              and(
                eq(environmentLeases.companyId, input.companyId),
                eq(environmentLeases.id, createdProbeLeaseId),
              ),
            );
          probeLeaseDeleted = true;
        };
        releaseFoundryProxy = releaseProbeLease;
      }
      const targetLeaseId =
        input.executionTarget?.kind === "remote" &&
        typeof input.executionTarget.leaseId === "string" &&
        input.executionTarget.leaseId.trim().length > 0
          ? input.executionTarget.leaseId.trim()
          : null;
      const identitySvc =
        awsCfg.authMode === "iam_role_oidc"
          ? (await import("./workload-identity.js")).workloadIdentityService(db)
          : null;
      try {
        const awsProxy = await startAwsBedrockInferenceProxy({
          credentialCache:
            input.awsStsCredentialCache ?? defaultAwsStsCredentialCache,
          credentialRequest: {
            companyId: input.companyId,
            connectionId: selection.connection.id,
            connectionName: selection.connection.name,
            secretRevisionOrHash: freshness
              ? `v${freshness.version}-e${freshness.epoch}`
              : hashAwsCredentialForCache(value),
            region: awsCfg.region,
            authMode: awsCfg.authMode,
            roleArn: awsCfg.roleArn,
            accessKeyId: awsCfg.accessKeyId,
            secretAccessKey: value,
            expectedIssuer: awsCfg.workloadIdentityIssuer ?? null,
            ...(identitySvc
              ? {
                  signConnectionToken: (signInput) =>
                    identitySvc.signConnectionToken(signInput),
                }
              : {}),
          },
          region: awsCfg.region,
          bedrockRuntimeOrigin: awsEndpoints.bedrockRuntimeOrigin,
          pathPrefix,
          discoveredModels: effectiveRouting.models,
          isRemoteTarget,
          publicServerBaseUrl,
          remoteBinding: {
            grantId: selection.grant.id,
            secretId: credentialRef?.secretId ?? null,
            secretEpoch: freshness?.epoch ?? null,
            runId: input.runId ?? null,
            probeLeaseId,
            targetLeaseId,
          },
          verifyAccess: !isRemoteTarget
            ? async () => {
                if (input.runId) {
                  const [liveRun] = await db
                    .select({ status: heartbeatRuns.status })
                    .from(heartbeatRuns)
                    .where(
                      and(
                        eq(heartbeatRuns.companyId, input.companyId),
                        eq(heartbeatRuns.id, input.runId),
                      ),
                    )
                    .limit(1);
                  if (!liveRun || liveRun.status !== "running") {
                    throw unprocessable(
                      "AWS Bedrock inference proxy run is no longer active.",
                    );
                  }
                }
                const rechecked = await service.select({
                  ...input,
                  userId: input.responsibleUserId,
                  model: input.config.model,
                  runnerProvider: input.config.provider,
                  acpxAgent: input.config.acpxAgent,
                });
                if (
                  rechecked.connection.id !== selection.connection.id ||
                  rechecked.grant.id !== selection.grant.id
                ) {
                  throw unprocessable(
                    "AWS Bedrock & AgentCore connection grant is no longer active.",
                  );
                }
                if (freshness) {
                  const currentFreshness = await readFreshness();
                  if (
                    !currentFreshness ||
                    currentFreshness.epoch !== freshness.epoch
                  ) {
                    throw unprocessable(
                      "AWS Bedrock & AgentCore credential session epoch has expired.",
                    );
                  }
                }
              }
            : undefined,
          upstreamFetch: input.awsProxyUpstreamFetch,
        });
        releaseFoundryProxy = async () => {
          await awsProxy.release();
          await releaseProbeLease?.();
        };
        runtimeRoutingCredential = awsProxy.apiKey;
        effectiveRouting = { ...effectiveRouting, baseUrl: awsProxy.baseUrl };
      } catch (error) {
        if (error instanceof AwsStsCredentialError) {
          throw unprocessable(error.message, { code: error.code });
        }
        throw error;
      }
    }
    const routingLimits =
      effectiveRouting && harness === "opencode_local" && !input.skipModelLimitFetch
        ? await resolveOpenCodeModelLimits({
            route: effectiveRouting,
            baseUrl: aiRoutingBaseUrl(effectiveRouting, harness),
            credential: runtimeRoutingCredential,
            model: effectiveModel,
          })
        : undefined;
    const projected = effectiveRouting
      ? managedProviderRouting(
          effectiveRouting,
          harness,
          runtimeRoutingCredential,
          effectiveModel,
          routingLimits,
        )
      : undefined;
    if (projected) {
      const customHeaders = env.ANTHROPIC_CUSTOM_HEADERS ?? (await serverEnvironmentForRuns()).ANTHROPIC_CUSTOM_HEADERS;
      Object.assign(env, projected.env);
      if (projected.env.ANTHROPIC_CUSTOM_HEADERS && customHeaders !== undefined) {
        // Preserve secret references until adapter resolution; the adapter merges
        // attribution after resolving them. Ordinary gateway headers survive too.
        env.ANTHROPIC_CUSTOM_HEADERS = typeof customHeaders === "string"
          ? openRouterClaudeHeaders(customHeaders)
          : customHeaders;
      }
      if (projected.hermesConfig) await writeFile(path.join(providerHome, "config.yaml"), projected.hermesConfig, { mode: 0o600 });
      if (projected.codexConfig && effectiveRouting) {
        const routedBaseUrl = aiRoutingBaseUrl(effectiveRouting, harness);
        await writeFile(path.join(providerHome, "config.toml"), 'cli_auth_credentials_store = "file"\n' + projected.codexConfig, { mode: 0o600 });
        await writeFile(
          authFile,
          JSON.stringify({
            OPENAI_API_KEY: effectiveRouting.auth === "none" ? "paperclip-no-auth" : runtimeRoutingCredential,
            paperclip_routing: {
              base_url: routedBaseUrl,
              auth: effectiveRouting.auth === "none" ? "none" : "bearer",
              openrouter: isOpenRouterUrl(routedBaseUrl),
            },
          }),
          { mode: 0o600 },
        );
      }
    } else if (
      harness === "opencode_local"
      && !input.skipModelLimitFetch
      && (selection.attribution.provider === "openrouter" || effectiveModel.startsWith("openrouter/"))
    ) {
      const openRouterLimits = await resolveOpenRouterModelLimits(effectiveModel);
      if (openRouterLimits) {
        env.PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW = String(openRouterLimits.contextWindow);
        if (openRouterLimits.outputLimit !== undefined) {
          env.PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT = String(openRouterLimits.outputLimit);
        }
      }
    }
    const attribution = { ...selection.attribution } as typeof selection.attribution & { subscriptionId?: string };
    if (attribution.method === "subscription") {
      const subscription = {
        companyId: input.companyId, connectionId: selection.connection.id, grantId: selection.grant.id,
        provider: selection.attribution.provider, name: selection.connection.name,
        ownerUserId: selection.grant.subjectUserId, credential: value,
        session: credentialRef && freshness ? { secretId: credentialRef.secretId, epoch: freshness.epoch } : null,
      };
      attribution.subscriptionId = verifiedCachedEntry?.subscriptionId ?? await subscriptionService(db).register(subscription);
      if (!verifiedCachedEntry) {
        void refreshSubscriptionConnection(db, subscription, attribution.subscriptionId);
      }
    }
    if (
      canUseCredentialCache &&
      !verifiedCachedEntry &&
      !isPluginManaged &&
      !noAuth &&
      credentialRef &&
      freshness &&
      !isToolConnectionAttentionHealth(selection.connection.healthStatus)
    ) {
      const [policyRow] = await db
        .select({ aiBillingPolicy: companies.aiBillingPolicy })
        .from(companies)
        .where(eq(companies.id, input.companyId))
        .limit(1);
      const effectiveBillingPolicy =
        policyRow?.aiBillingPolicy === "subscription_only"
          ? "subscription_only"
          : "allow_paid";
      if (isSelectionAllowedByAiBillingPolicy(selection, effectiveBillingPolicy)) {
        rememberManagedAiCredentialCacheEntry(
          db,
          credentialCacheKey,
          {
            selection,
            credentialRef: {
              secretId: credentialRef.secretId,
              ...(credentialRef.versionSelector !== undefined
                ? { versionSelector: credentialRef.versionSelector }
                : {}),
            },
            noAuth,
            value,
            freshness,
            aiBillingPolicy: effectiveBillingPolicy,
            connectionUpdatedAtIso:
              selection.connection.updatedAt instanceof Date
                ? selection.connection.updatedAt.toISOString()
                : new Date(String(selection.connection.updatedAt)).toISOString(),
            grantUpdatedAtIso:
              selection.grant.updatedAt instanceof Date
                ? selection.grant.updatedAt.toISOString()
                : new Date(String(selection.grant.updatedAt)).toISOString(),
            subscriptionId: attribution.subscriptionId,
            cachedAtMs: Date.now(),
          },
          cacheGenerationBeforeRead,
        );
      }
    }
    const generation = createHash("sha256")
      .update(originalCredential)
      .digest("hex")
      .slice(0, 16);
    const identity = `${selection.grant.id}:${input.responsibleUserId ?? "shared"}:${generation}`;
    const sessionIdentity = `${selection.grant.id}:${input.responsibleUserId ?? "shared"}:${noAuth ? "no-auth" : isPluginManaged ? `plugin-ai:${routing!.pluginKey}:${selection.connection.id}` : `${credentialRef!.secretId}:${freshness!.epoch}`}`;
    let homeRemoved = false;
    let pluginLeaseReleased = false;
    let ownsGoogleRecovery = false;
    let removalOnly = false;
    let deferredWriteback: { cause: unknown } | undefined;
    const removeHome = async (options?: ManagedAiRuntimeCleanupOptions) => {
      if (!options?.preservePluginLease && !pluginLeaseReleased) {
        await releasePluginAi?.();
        pluginLeaseReleased = true;
      }
      if (!homeRemoved) {
        await releaseFoundryProxy?.();
        if (home) await rm(home, { recursive: true, force: true });
        homeRemoved = true;
        releaseCredentialHome?.();
      }
    };
    let cleanupRunning: Promise<void> | undefined;
    const cleanupRuntime = async (options?: ManagedAiRuntimeCleanupOptions): Promise<void> => {
      while (cleanupRunning) await cleanupRunning;
      if (homeRemoved && (options?.preservePluginLease || pluginLeaseReleased || !releasePluginAi)) return;
      cleanupRunning = (async () => {
        const cleanup = async () => {
        if (removalOnly || homeRemoved) {
          await removeHome(options);
          return;
        }
        let googleRecovery: ReturnType<typeof quotaCredentialRecovery> | undefined;
        let durableGoogleRefresh = false;
        try {
          if (subscriptionFile) {
            const incoming = antigravitySubscription
              ? await readLocalAiCredentialFile(authFile).then(sanitizeAntigravityCredential)
                  .catch((error: NodeJS.ErrnoException) => (error?.code === "ENOENT" ? originalCredential : Promise.reject(error)))
              : undefined;
            if (antigravitySubscription && incoming !== originalCredential) {
              const accountEmail = selection.grant.providerTenant?.name;
              if (!credentialRef || !freshness || !accountEmail) throw new Error("The selected Google credential recovery authority is unavailable");
              googleRecovery = quotaCredentialRecovery(input.companyId, selection.grant.id);
              const prior = await googleRecovery.read();
              if (prior && prior.value !== incoming && !ownsGoogleRecovery) {
                // A previous retired owner keeps its first recoverable refresh.
                // Settle it before this owner can stage another generation.
                await aiConnectionService(db).runtimeCredential(selection);
              }
              // Physical retirement is the caller's cleanup precondition. Save
              // before network verification or a database write can fail; only
              // this exact grant generation may later consume the encrypted copy.
              await googleRecovery.write({ companyId: input.companyId, grantId: selection.grant.id,
                connectionId: selection.connection.id, secretId: credentialRef.secretId,
                baseHash: quotaCredentialHash(value), value: incoming!, provider: "google",
                google: { sessionEpoch: freshness.epoch, baseVersion: freshness.version,
                  versionSelector: credentialRef.versionSelector ?? "latest", accountEmail, verified: false } });
              ownsGoogleRecovery = true;
            }
            // Verification itself can consume a rotating refresh. Until its
            // newest result is durably journaled, the private home owns it.
            durableGoogleRefresh = false;
            const refreshed = antigravitySubscription
              ? await prepareAntigravityCredentialWriteback({ originalCredential,
                  refreshedCredential: incoming!, managedHome: providerHome,
                  accountEmail: selection.grant.providerTenant?.name,
                })
              : await readFile(authFile, "utf8")
                  .catch((error: NodeJS.ErrnoException) => (error?.code === "ENOENT" ? originalCredential : Promise.reject(error)));
            if (googleRecovery) {
              const pending = await googleRecovery.read();
              if (!pending?.google) throw new Error("The Google credential recovery journal is unavailable");
              await googleRecovery.write({ ...pending, value: refreshed, google: { ...pending.google, verified: true } });
              durableGoogleRefresh = true;
            }
            if (refreshed !== originalCredential) {
              // A quota exchange can hold this company lock for 60 seconds.
              // Retry its 30-second acquisition timeout without discarding the
              // provider's only copy of a rotated, single-use refresh token.
              const writeBack = () => withAccountHomeSecretMutationLock(undefined, input.companyId, () => db.transaction(async (tx) => {
                const [grant] = await tx
                  .select()
                  .from(connectionGrants)
                  .where(
                    and(
                      eq(connectionGrants.id, selection.grant.id),
                      eq(connectionGrants.companyId, input.companyId),
                    ),
                  )
                  .for("update");
                // A missing or revoked grant blocks the write-back. Among
                // active copies, the merge decision below keeps the
                // credential with the newest provider freshness field.
                if (!grant || grant.status !== "active") return;
                const ref = grant.credentialSecretRefs.find(
                  (r) => r.configPath === "ai.credential",
                );
                if (!ref) return;
                if (antigravitySubscription && (!credentialRef || ref.secretId !== credentialRef.secretId
                  || ref.versionSelector !== credentialRef.versionSelector
                  || grant.providerTenant?.name?.toLowerCase() !== selection.grant.providerTenant?.name?.toLowerCase())) return;
                // Lock the referenced secret row for the rest of this
                // transaction. The grant-row lock above does not cover it,
                // so an authorized rotation of this secret could otherwise
                // land between the read and the write below and be
                // overwritten by this stale write-back.
                const [currentSecret] = await tx
                  .select({ id: companySecrets.id, epoch: companySecrets.aiSessionEpoch, version: companySecrets.latestVersion })
                  .from(companySecrets)
                  .where(
                    and(
                      eq(companySecrets.id, ref.secretId),
                      eq(companySecrets.companyId, input.companyId),
                    ),
                  )
                  .for("update");
                if (antigravitySubscription && (!freshness || !currentSecret || currentSecret.epoch !== freshness.epoch
                  || currentSecret.version !== freshness.version)) return;
                const current = await aiConnectionService(
                  tx as unknown as Db,
                ).credential({ ...selection, grant });
                if (antigravitySubscription) {
                  // Google refresh tokens have no provider freshness counter. Only
                  // the exact selected generation may replace itself; a reconnect,
                  // rotation, grant remap or concurrent refresh wins over this run.
                  if (sanitizeAntigravityCredential(current) !== originalCredential) return;
                  await secretService(tx).rotate(ref.secretId,
                    { value: refreshed, preserveAiSessionEpoch: true }, { userId: grant.subjectUserId });
                  return;
                }
                const destination = path.join(
                  providerHome,
                  "current-auth.json",
                );
                await writeFile(destination, current, { mode: 0o600 });
                const decision =
                  input.binding.provider === "openai"
                    ? await decideCodexAuthMerge(authFile, destination, {
                        errorLabel: "AI account refresh",
                      })
                    : await decideGrokAuthMerge(authFile, destination, {
                        errorLabel: "AI account refresh",
                      });
                if (decision !== 10) return;
                await secretService(tx).rotate(
                  ref.secretId,
                  { value: refreshed, preserveAiSessionEpoch: true },
                  { userId: grant.subjectUserId },
                );
                // Keep grant.updatedAt for explicit account/access changes.
                // The rotated secret revision invalidates quota caches without
                // rejecting an otherwise valid in-flight reconnect.
              }));
              for (let attempt = 0; ; attempt++) {
                try { await writeBack(); break; }
                catch (error) {
                  if (attempt >= 2 || (error as NodeJS.ErrnoException)?.code !== WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE) throw error;
                }
              }
            }
          }
          await googleRecovery?.clear();
          // A committed save, intentional generation discard, or encrypted
          // recovery handoff must own the refresh before deleting its home.
          removalOnly = true;
          await removeHome(options);
        } catch (error) {
          if (!durableGoogleRefresh && !removalOnly) throw error;
          // Once native retirement and encrypted fsync transfer ownership, the
          // original controller/home is unnecessary for next-use recovery.
          if (!removalOnly) {
            removalOnly = true;
            deferredWriteback = { cause: error };
          }
          await removeHome(options);
          if (deferredWriteback) throw new RetiredCredentialRecoveryError(deferredWriteback.cause);
        }
      };
      // Journal writes and generation checks share the same reconnect fence.
      try {
        return await (antigravitySubscription
          ? withAccountHomeSecretMutationLock(undefined, input.companyId, cleanup) : cleanup());
      } catch (error) {
        if (retainedCleanupScope && !homeRemoved) retainAiCredentialCleanup({ scope: retainedCleanupScope, home: providerHome, cleanup: options?.preservePluginLease ? cleanupPreservingPluginLease : cleanupRuntime });
        throw error;
      }
      })().finally(() => { cleanupRunning = undefined; });
      return cleanupRunning;
    };
    const cleanupPreservingPluginLease = () => cleanupRuntime({ preservePluginLease: true });
    return {
      sessionIdentity,
      ...(retainedCleanupScope ? { retainedCleanupScope } : {}),
      ...(subscriptionFile && (input.binding.provider === "openai" || input.binding.provider === "xai") && credentialRef && freshness ? {
        credentialWriteback: { grantId: selection.grant.id, secretId: credentialRef.secretId, sessionEpoch: freshness.epoch,
          versionSelector: credentialRef.versionSelector ?? "latest" } satisfies ManagedAiCredentialWritebackBinding,
      } : {}),
      ...(antigravitySubscription && credentialRef && freshness ? {
        credentialWriteback: { grantId: selection.grant.id, secretId: credentialRef.secretId, sessionEpoch: freshness.epoch,
          versionSelector: credentialRef.versionSelector ?? "latest",
          google: { credentialSha256: createHash("sha256").update(originalCredential, "utf8").digest("hex") } } satisfies ManagedAiCredentialWritebackBinding,
      } : {}),
      config: {
        ...input.config,
        ...(preparedPluginAi?.model ? { model: preparedPluginAi.model } : {}),
        ...projected?.config,
        ...(routing ? { managedAiRouting: routing } : {}),
        env,
        managedAiConnection: { ...attribution, identity, sessionIdentity },
      },
      attribution,
      accountName: selection.connection.name,
      accountOwnerUserId: selection.grant.subjectUserId,
      // The Google account a subscription grant signs in with; the Runner compares only its digest.
      ...(antigravitySubscription && selection.grant.providerTenant?.name ? { accountEmail: selection.grant.providerTenant.name } : {}),
      identity,
      ...(input.isRemoteTarget !== undefined || input.executionTarget !== undefined
        ? {
            preparedForRemoteTarget: Boolean(
              input.isRemoteTarget ?? input.executionTarget?.kind === "remote",
            ),
          }
        : {}),
      ...(input.runId !== undefined ? { boundRunId: input.runId } : {}),
      home,
      cleanup: cleanupRuntime,
    };
  } catch (error) {
    await releaseFoundryProxy?.();
    await releasePluginAi?.();
    if (home) await rm(home, { recursive: true, force: true });
    releaseCredentialHome?.();
    throw error;
  }
}

export const NATIVE_PROBE_CLEANUP_PENDING = "native_probe_cleanup_pending";

/** A test without a managed AI connection reports the Runner's own error. */
export function isNativeProbeCleanupPending(error: unknown): boolean {
  return error instanceof NativeEnvironmentProbeCleanupError || error instanceof HttpError && (error.details as { code?: unknown } | undefined)?.code === NATIVE_PROBE_CLEANUP_PENDING;
}

export async function withManagedAiProbe<T>(
  db: Db,
  input: Parameters<typeof prepareManagedAiRuntime>[1],
  probe: (runtime: Awaited<ReturnType<typeof prepareManagedAiRuntime>>) => Promise<T>,
): Promise<T> {
  const runtime = await prepareManagedAiRuntime(db, { ...input, skipModelLimitFetch: true });
  let retained = false;
  try {
    return await probe(runtime);
  }
  catch (error) {
    if (error instanceof NativeEnvironmentProbeCleanupError) {
      // Keep the selected credential generation until the native owner has
      // retired and completed its refresh handoff. HTTP need not wait for it.
      retained = true;
      const retryCleanup = (error as { retryCleanup?: () => Promise<void> }).retryCleanup;
      retainAiCredentialCleanup({ scope: runtime.retainedCleanupScope!, home: runtime.home && path.join(runtime.home, "provider"), cleanup: runtime.cleanup, retired: error.retired,
        ...(typeof retryCleanup === "function" ? { retryRetirement: () => retryCleanup.call(error) } : {}) });
      throw unprocessable("The native account test is still cleaning up. Retry after runtime cleanup completes.", { code: NATIVE_PROBE_CLEANUP_PENDING });
    }
    throw error;
  } finally {
    if (!retained) {
      try { await runtime.cleanup(); }
      catch (error) {
        if (runtime.retainedCleanupScope && !(error instanceof RetiredCredentialRecoveryError)) {
          retainAiCredentialCleanup({ scope: runtime.retainedCleanupScope, home: runtime.home && path.join(runtime.home, "provider"), cleanup: runtime.cleanup });
        }
        throw error;
      }
    }
  }
}
