import { and, eq, ne, sql } from "drizzle-orm";
import { agents, plugins, toolConnections, type Db } from "@paperclipai/db";
import {
  AI_PROVIDER_BUDGET_EXHAUSTED_ERROR_CODE,
  aiConnectionMetadataSchema,
  aiProviderCatalogResultSchema,
  aiProviderPluginDescriptorSchema,
  type AiProviderCatalogResult,
} from "@paperclipai/shared";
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

  constructor(
    message: string,
    context: { companyId: string; agentId: string; pluginKey: string },
  ) {
    super(message);
    this.name = "AiProviderBudgetExhaustedError";
    this.companyId = context.companyId;
    this.agentId = context.agentId;
    this.pluginKey = context.pluginKey;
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

function readAgentAiConnectionId(runtimeConfig: unknown): string | null {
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

/**
 * Returns the plugin key when `connection` belongs to an AI provider plugin
 * configured as a single-agent starter harness (`hideFromProviderPicker: true`
 * and `onboardingAutoAssign: true`), or `null` otherwise.
 */
export async function findSingleAgentStarterPluginKey(
  db: Db,
  connection: { config?: Record<string, unknown> | null } | null | undefined,
): Promise<string | null> {
  if (!connection?.config || typeof connection.config !== "object") return null;
  const aiMeta = aiConnectionMetadataSchema.safeParse(
    (connection.config as Record<string, unknown>).ai,
  );
  const pluginKey =
    aiMeta.success && aiMeta.data.routing?.kind === "plugin"
      ? aiMeta.data.routing.pluginKey
      : undefined;
  if (!pluginKey) return null;
  const [pluginRow] = await db
    .select({ manifestJson: plugins.manifestJson })
    .from(plugins)
    .where(eq(plugins.pluginKey, pluginKey))
    .limit(1);
  const aiProvider = (pluginRow?.manifestJson as { aiProvider?: unknown } | null | undefined)?.aiProvider;
  const parsed = aiProvider ? aiProviderPluginDescriptorSchema.safeParse(aiProvider) : null;
  if (
    parsed?.success &&
    parsed.data.managedHarness?.hideFromProviderPicker === true &&
    parsed.data.managedHarness?.onboardingAutoAssign === true
  ) {
    return pluginKey;
  }
  return null;
}

/**
 * Checks whether binding `targetAgentId` to `connection` would violate the
 * single-agent starter limit (another non-terminated agent already uses a
 * connection for the same starter plugin).
 */
export async function hasConflictingSingleAgentStarterBinding(
  db: Db,
  connection: { id: string; config?: Record<string, unknown> | null },
  targetAgentId: string,
): Promise<boolean> {
  const starterPluginKey = await findSingleAgentStarterPluginKey(db, connection);
  if (!starterPluginKey) return false;
  const matchingConnections = await db
    .select({ id: toolConnections.id })
    .from(toolConnections)
    .where(
      sql`${toolConnections.config}->'ai'->'routing'->>'kind' = 'plugin' AND ${toolConnections.config}->'ai'->'routing'->>'pluginKey' = ${starterPluginKey}`,
    );
  const connectionIds = new Set(matchingConnections.map((row) => row.id));
  connectionIds.add(connection.id);
  const activeAgents = await db
    .select({ id: agents.id, runtimeConfig: agents.runtimeConfig })
    .from(agents)
    .where(ne(agents.status, "terminated"));
  return activeAgents.some((row) => {
    if (row.id === targetAgentId) return false;
    const boundConnectionId = readAgentAiConnectionId(row.runtimeConfig);
    return boundConnectionId !== null && connectionIds.has(boundConnectionId);
  });
}
