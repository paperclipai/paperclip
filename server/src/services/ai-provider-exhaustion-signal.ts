import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { agents, aiConnectionPools, plugins, toolConnections, type Db } from "@paperclipai/db";
import {
  AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE,
  aiConnectionMetadataSchema,
  aiProviderCatalogResultSchema,
  aiProviderPluginDescriptorSchema,
  type AiProviderCatalogResult,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { invalidateAiProviderCatalogCache } from "./ai-provider-catalog-cache.js";
import { publishLiveEvent } from "./live-events.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

const AI_PROVIDER_BUDGET_EXHAUSTED_PATTERN =
  /ai_provider_budget_exhausted|managed_ai_budget_exhausted|budget_exceeded|budget_exhausted|starter credit has been used up/i;

const SINGLE_CATALOG_TIMEOUT_MS = 5_000;

export class AiProviderBudgetExhaustedError extends Error {
  readonly status = 402;
  readonly code = AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE;
  readonly companyId: string;
  readonly agentId: string;
  readonly pluginKey: string;
  readonly connectionId?: string;

  constructor(
    message: string,
    context: { companyId: string; agentId: string; pluginKey: string; connectionId?: string },
  ) {
    super(message);
    this.name = "AiProviderBudgetExhaustedError";
    this.companyId = context.companyId;
    this.agentId = context.agentId;
    this.pluginKey = context.pluginKey;
    if (context.connectionId) {
      this.connectionId = context.connectionId;
    }
  }
}

export function isAiProviderBudgetExhaustedError(
  err: unknown,
): err is AiProviderBudgetExhaustedError {
  return (
    err instanceof AiProviderBudgetExhaustedError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { code?: unknown }).code === AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE)
  );
}

const AI_PROVIDER_BUDGET_CHECKABLE_ERROR_CODES = new Set([
  "adapter_failed",
  "acpx_turn_failed",
  "acpx_auth_required",
  "codex_auth_required",
  "native_provider_terminal_failed",
  "native_session_interrupted",
  "provider_session_open_rejected",
  "provider_invalid_credentials",
  "provider_quota",
  "provider_rate_limited",
  "provider_error",
  "provider_transport_failed",
]);

/**
 * Returns true when a failed run's adapter error code could have been caused
 * by an exhausted AI provider plugin budget (generic adapter failures or typed
 * provider/turn quota errors), while leaving unrelated errors untouched.
 */
export function shouldCheckAiProviderBudgetExhaustion(
  errorCode: string | null | undefined,
): boolean {
  return !errorCode || AI_PROVIDER_BUDGET_CHECKABLE_ERROR_CODES.has(errorCode);
}

export function isAiProviderBudgetExhaustedMessage(
  message: string | null | undefined,
): boolean {
  return typeof message === "string" && AI_PROVIDER_BUDGET_EXHAUSTED_PATTERN.test(message);
}

export function publishAiProviderBudgetExhaustedEvent(input: {
  companyId: string;
  pluginKey: string;
  agentId?: string;
}): void {
  publishLiveEvent({
    companyId: input.companyId,
    type: "ai_provider.budget_exhausted",
    payload: {
      pluginKey: input.pluginKey,
      ...(input.agentId ? { agentId: input.agentId } : {}),
    },
  });
}

export function throwAiProviderBudgetExhausted(input: {
  companyId: string;
  agentId: string;
  pluginKey: string;
  connectionId?: string;
  message: string;
}): never {
  publishAiProviderBudgetExhaustedEvent({
    companyId: input.companyId,
    pluginKey: input.pluginKey,
    agentId: input.agentId,
  });
  throw new AiProviderBudgetExhaustedError(input.message, {
    companyId: input.companyId,
    agentId: input.agentId,
    pluginKey: input.pluginKey,
    ...(input.connectionId ? { connectionId: input.connectionId } : {}),
  });
}

/**
 * Fetches the authenticated live catalog for a single AI provider plugin worker
 * without touching any other installed plugin or creating managed connections.
 */
export function withRpcTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function readSingleAiProviderPluginCatalog(
  workerManager: PluginWorkerManager,
  pluginId: string,
  timeoutMs = SINGLE_CATALOG_TIMEOUT_MS,
): Promise<AiProviderCatalogResult | null> {
  if (!workerManager.isRunning(pluginId)) return null;
  invalidateAiProviderCatalogCache(workerManager, pluginId);
  try {
    const raw = await withRpcTimeout(
      workerManager.call(pluginId, "getAiProviderCatalog", {}),
      timeoutMs,
      "Timed out reading AI provider catalog",
    );
    const parsed = aiProviderCatalogResultSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const SINGLE_AGENT_STARTER_LIMIT_ERROR_CODE = "ai_connection_single_agent_limit";

export function readAgentAiConnectionId(runtimeConfig: unknown): string | null {
  if (!runtimeConfig || typeof runtimeConfig !== "object" || Array.isArray(runtimeConfig)) {
    return null;
  }
  const aiConnection = (runtimeConfig as Record<string, unknown>).aiConnection;
  if (!aiConnection || typeof aiConnection !== "object" || Array.isArray(aiConnection)) {
    return null;
  }
  const connectionId = (aiConnection as Record<string, unknown>).connectionId;
  return typeof connectionId === "string" && connectionId.trim() ? connectionId.trim() : null;
}

/**
 * Authoritatively checks whether an agent is bound to an AI provider plugin
 * whose authenticated worker catalog currently reports `budgetExhausted === true`.
 * Queries only the bound plugin's worker so unrelated plugins cannot slow down
 * run completion, and never trusts arbitrary run stdout/stderr text.
 */
export async function findExhaustedBoundAiProviderPluginKey(
  db: Db,
  pluginWorkerManager: PluginWorkerManager | undefined,
  agent: { companyId: string; runtimeConfig: unknown },
  resolvedConnectionId?: string | null,
): Promise<string | null> {
  if (!pluginWorkerManager || typeof (db as { select?: unknown }).select !== "function") {
    return null;
  }
  const connectionId =
    (typeof resolvedConnectionId === "string" && resolvedConnectionId.trim()
      ? resolvedConnectionId.trim()
      : null) ?? readAgentAiConnectionId(agent.runtimeConfig);
  if (!connectionId) return null;
  try {
    const [conn] = await db
      .select({ config: toolConnections.config })
      .from(toolConnections)
      .where(
        and(
          eq(toolConnections.id, connectionId),
          eq(toolConnections.companyId, agent.companyId),
          eq(toolConnections.connectionPurpose, "ai"),
          eq(toolConnections.enabled, true),
          eq(toolConnections.status, "active"),
        ),
      )
      .limit(1);
    if (!conn) return null;
    const aiMeta = aiConnectionMetadataSchema.safeParse(
      (conn.config as Record<string, unknown> | null)?.ai,
    );
    const pluginKey =
      aiMeta.success && aiMeta.data.routing?.kind === "plugin"
        ? aiMeta.data.routing.pluginKey
        : undefined;
    if (!pluginKey) return null;
    const [pluginRow] = await db
      .select({ id: plugins.id, manifestJson: plugins.manifestJson })
      .from(plugins)
      .where(and(eq(plugins.pluginKey, pluginKey), eq(plugins.status, "ready")))
      .limit(1);
    if (!pluginRow) return null;
    const manifest = pluginRow.manifestJson as
      | { capabilities?: readonly string[]; aiProvider?: unknown }
      | null
      | undefined;
    if (!manifest?.capabilities?.includes("ai.providers.provide") || !manifest.aiProvider) {
      return null;
    }
    const parsed = aiProviderPluginDescriptorSchema.safeParse(manifest.aiProvider);
    if (!parsed.success) return null;
    const catalog = await readSingleAiProviderPluginCatalog(pluginWorkerManager, pluginRow.id);
    return catalog?.budgetExhausted === true ? pluginKey : null;
  } catch {
    return null;
  }
}

function extractPluginKeyFromConnection(
  connection: { config?: Record<string, unknown> | null } | null | undefined,
): string | null {
  if (!connection?.config || typeof connection.config !== "object") return null;
  const aiMeta = aiConnectionMetadataSchema.safeParse(
    (connection.config as Record<string, unknown>).ai,
  );
  return aiMeta.success && aiMeta.data.routing?.kind === "plugin"
    ? aiMeta.data.routing.pluginKey ?? null
    : null;
}

function isSingleAgentStarterManifest(manifestJson: unknown): boolean {
  const aiProvider = (manifestJson as { aiProvider?: unknown } | null | undefined)?.aiProvider;
  const parsed = aiProvider ? aiProviderPluginDescriptorSchema.safeParse(aiProvider) : null;
  return Boolean(
    parsed?.success &&
      parsed.data.managedHarness?.hideFromProviderPicker === true &&
      parsed.data.managedHarness?.onboardingAutoAssign === true,
  );
}

/**
 * Returns the plugin key when `connection` belongs to an AI provider plugin
 * configured as a single-agent starter harness (`hideFromProviderPicker: true`
 * and `onboardingAutoAssign: true`), or `null` otherwise.
 */
export async function findSingleAgentStarterPluginKey(
  db: Db,
  connection: { config?: Record<string, unknown> | null } | null | undefined,
): Promise<string | null> {
  const pluginKey = extractPluginKeyFromConnection(connection);
  if (!pluginKey) return null;
  const [pluginRow] = await db
    .select({ manifestJson: plugins.manifestJson })
    .from(plugins)
    .where(eq(plugins.pluginKey, pluginKey))
    .limit(1);
  return isSingleAgentStarterManifest(pluginRow?.manifestJson) ? pluginKey : null;
}

/**
 * Checks whether binding `targetAgentId` to `connection` would violate the
 * single-agent starter limit within `companyId` (another non-terminated agent
 * in the same company already uses a connection for the same starter plugin).
 */
export async function hasConflictingSingleAgentStarterBinding(
  db: Db,
  companyId: string,
  connection: { id: string; config?: Record<string, unknown> | null },
  targetAgentId: string | null | undefined,
  knownStarterPluginKey?: string | null,
): Promise<boolean> {
  const starterPluginKey =
    knownStarterPluginKey ?? (await findSingleAgentStarterPluginKey(db, connection));
  if (!starterPluginKey) return false;
  const matchingConnections = await db
    .select({ id: toolConnections.id })
    .from(toolConnections)
    .where(
      and(
        eq(toolConnections.companyId, companyId),
        sql`${toolConnections.config}->'ai'->'routing'->>'kind' = 'plugin' AND ${toolConnections.config}->'ai'->'routing'->>'pluginKey' = ${starterPluginKey}`,
      ),
    );
  const connectionIds = new Set(matchingConnections.map((row) => row.id));
  connectionIds.add(connection.id);
  const activeAgents = await db
    .select({ id: agents.id, runtimeConfig: agents.runtimeConfig })
    .from(agents)
    .where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated")));
  return activeAgents.some((row) => {
    if (targetAgentId && row.id === targetAgentId) return false;
    const boundConnectionId = readAgentAiConnectionId(row.runtimeConfig);
    return boundConnectionId !== null && connectionIds.has(boundConnectionId);
  });
}

/**
 * Returns the starter plugin key if any member connection in a connection pool
 * belongs to a single-agent starter harness, or `null` otherwise.
 * Batches both connection and plugin lookups so pool size never causes N+1 queries.
 */
export async function findPoolSingleAgentStarterPluginKey(
  db: Db,
  companyId: string,
  memberConnectionIds: readonly string[],
): Promise<string | null> {
  const uniqueIds = [...new Set(memberConnectionIds.filter((id) => typeof id === "string" && id.trim()))];
  if (uniqueIds.length === 0) return null;
  if (typeof (db as { select?: unknown }).select !== "function") return null;
  const rows = await db
    .select({ id: toolConnections.id, config: toolConnections.config })
    .from(toolConnections)
    .where(and(eq(toolConnections.companyId, companyId), inArray(toolConnections.id, uniqueIds)));
  const pluginKeys = [
    ...new Set(
      rows
        .map((row) => extractPluginKeyFromConnection(row))
        .filter((key): key is string => Boolean(key)),
    ),
  ];
  if (pluginKeys.length === 0) return null;
  const pluginRows = await db
    .select({ pluginKey: plugins.pluginKey, manifestJson: plugins.manifestJson })
    .from(plugins)
    .where(inArray(plugins.pluginKey, pluginKeys));
  for (const pluginRow of pluginRows) {
    if (isSingleAgentStarterManifest(pluginRow.manifestJson)) {
      return pluginRow.pluginKey;
    }
  }
  return null;
}

/**
 * Enforces the single-agent starter inference limit atomically inside a write
 * transaction by acquiring a company+plugin transactional advisory lock before
 * checking for conflicting active agents, and rejects connection pools that
 * include a single-agent starter connection.
 */
export async function assertSingleAgentStarterBindingInTransaction(
  tx: Db,
  input: {
    companyId: string;
    targetAgentId?: string | null;
    runtimeConfig: unknown;
  },
): Promise<void> {
  const connectionId = readAgentAiConnectionId(input.runtimeConfig);
  if (!connectionId) return;
  if (typeof (tx as { select?: unknown }).select !== "function") return;
  const [connection] = await tx
    .select({ id: toolConnections.id, config: toolConnections.config })
    .from(toolConnections)
    .where(and(eq(toolConnections.id, connectionId), eq(toolConnections.companyId, input.companyId)))
    .limit(1);
  if (!connection) return;
  const rawConfig = connection.config as Record<string, unknown> | null;
  if (rawConfig && typeof rawConfig === "object" && "aiRouter" in rawConfig && rawConfig.aiRouter) {
    const [pool] = await tx
      .select({ config: aiConnectionPools.config })
      .from(aiConnectionPools)
      .where(
        and(
          eq(aiConnectionPools.id, connection.id),
          eq(aiConnectionPools.companyId, input.companyId),
        ),
      )
      .limit(1);
    const memberIds = pool?.config?.members?.map((member) => member.binding.connectionId) ?? [];
    if (await findPoolSingleAgentStarterPluginKey(tx, input.companyId, memberIds)) {
      throw unprocessable(
        "Starter inference connections cannot be used in a connection pool.",
        { code: SINGLE_AGENT_STARTER_LIMIT_ERROR_CODE },
      );
    }
    return;
  }
  const starterPluginKey = await findSingleAgentStarterPluginKey(tx, connection);
  if (!starterPluginKey) return;
  if (typeof (tx as { execute?: unknown }).execute === "function") {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`ai-starter-agent:${input.companyId}:${starterPluginKey}`}, 0))`,
    );
  }
  if (
    await hasConflictingSingleAgentStarterBinding(
      tx,
      input.companyId,
      connection,
      input.targetAgentId ?? null,
      starterPluginKey,
    )
  ) {
    throw unprocessable(
      "Starter inference is limited to one agent. Connect a model provider to create another agent.",
      { code: SINGLE_AGENT_STARTER_LIMIT_ERROR_CODE },
    );
  }
}
