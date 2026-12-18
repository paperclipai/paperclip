import { and, eq, is, ne, sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import { heartbeatRunEvents, heartbeatRuns, plugins, type Db } from "@paperclipai/db";
import type { IssuePluginChatEmbed, PaperclipPluginManifestV1 } from "@paperclipai/shared";

export const RUNTIME_ACTIVITY_EVENT = "runtime.activity.recorded";
export const DEFAULT_DECLARED_AGENT_SLOT_ACTIVATIONS_CACHE_TTL_MS = 60_000;
export interface TaskPanelActivation { pluginKey: string; slotId: string }
export interface ReadDeclaredAgentSlotOptions { cacheTtlMs?: number }

type DeclaredSlotKind = "taskSidePanel" | "chatEmbed";
type DeclaredUiSlots = NonNullable<NonNullable<PaperclipPluginManifestV1["ui"]>["slots"]>;

interface DeclaredActivity {
  namespace: string;
  activityKey: string;
}

interface DeclaredAgentSlotActivations {
  byActivation: Map<string, TaskPanelActivation[]>;
  declaredPayloads: DeclaredActivity[];
  signature: string;
}

interface DeclaredActivationsCacheEntry {
  generation: number;
  expiresAt: number;
  value?: DeclaredAgentSlotActivations;
  pending?: Promise<DeclaredAgentSlotActivations>;
}

interface CachedIssuePluginChatEmbed {
  embed: IssuePluginChatEmbed;
  recordedAtSortKey: string;
}

interface SettledRunChatEmbedsCacheEntry {
  generation: number;
  expiresAt: number;
  embeds: CachedIssuePluginChatEmbed[];
}

const MAX_SETTLED_CHAT_EMBED_RUNS = 4096;

let declaredActivationsCacheGeneration = 0;
const declaredActivationsCache = new WeakMap<
  Db,
  Map<DeclaredSlotKind, DeclaredActivationsCacheEntry>
>();
const settledRunChatEmbedsCache = new WeakMap<
  Db,
  Map<string, SettledRunChatEmbedsCacheEntry>
>();

export function clearDeclaredAgentSlotActivationsCache(db?: Db): void {
  if (db) {
    declaredActivationsCache.delete(db);
    settledRunChatEmbedsCache.delete(db);
    return;
  }
  declaredActivationsCacheGeneration += 1;
}

function activationLookupKey(namespace: string, activityKey: string): string {
  return `${namespace}\u0000${activityKey}`;
}

function matchesDeclaredActivitiesSql(
  activityExpr: ReturnType<typeof sql>,
  declaredPayloads: readonly DeclaredActivity[],
) {
  return sql`${activityExpr} IN (${sql.join(
    declaredPayloads.map((payload) => sql`${JSON.stringify(payload)}::jsonb`),
    sql`, `,
  )})`;
}

async function queryDeclaredAgentSlotActivations(
  db: Db,
  kind: DeclaredSlotKind,
): Promise<DeclaredAgentSlotActivations> {
  const installedPlugins = await db
    .select({
      pluginKey: plugins.pluginKey,
      slots: sql<DeclaredUiSlots | null>`${plugins.manifestJson}->'ui'->'slots'`,
    })
    .from(plugins)
    .where(ne(plugins.status, "uninstalled"));

  const byActivation = new Map<string, TaskPanelActivation[]>();
  const declaredPayloads: DeclaredActivity[] = [];
  for (const plugin of installedPlugins) {
    const slots = Array.isArray(plugin.slots)
      ? plugin.slots
      : ((plugin as { manifest?: PaperclipPluginManifestV1 | null }).manifest?.ui?.slots ?? []);
    for (const slot of slots) {
      if (slot.type !== "detailTab" || !slot.entityTypes?.includes("agent")) continue;
      const activation = kind === "taskSidePanel" ? slot.taskSidePanel?.activation : slot.chatEmbed?.activation;
      if (!activation?.namespace || !activation?.activityKey) continue;
      const key = activationLookupKey(activation.namespace, activation.activityKey);
      const list = byActivation.get(key);
      const entry = { pluginKey: plugin.pluginKey, slotId: slot.id };
      if (list) {
        list.push(entry);
      } else {
        byActivation.set(key, [entry]);
        declaredPayloads.push({
          namespace: activation.namespace,
          activityKey: activation.activityKey,
        });
      }
    }
  }
  const signature = [...byActivation.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entries]) => `${key}=${entries.map((e) => `${e.pluginKey}:${e.slotId}`).sort().join(",")}`)
    .join(";");
  return { byActivation, declaredPayloads, signature };
}

async function loadDeclaredAgentSlotActivations(
  db: Db,
  kind: DeclaredSlotKind,
  cacheTtlMs = 0,
): Promise<DeclaredAgentSlotActivations> {
  if (cacheTtlMs <= 0 || is(db, PgTransaction)) {
    return queryDeclaredAgentSlotActivations(db, kind);
  }

  let byKind = declaredActivationsCache.get(db);
  if (!byKind) {
    byKind = new Map();
    declaredActivationsCache.set(db, byKind);
  }

  const now = Date.now();
  const current = byKind.get(kind);
  if (current && current.generation === declaredActivationsCacheGeneration) {
    if (current.value && now < current.expiresAt) {
      return current.value;
    }
    if (current.pending) {
      return current.pending;
    }
  }

  const startedGeneration = declaredActivationsCacheGeneration;
  const entry: DeclaredActivationsCacheEntry = {
    generation: startedGeneration,
    expiresAt: now + cacheTtlMs,
  };
  const pending = queryDeclaredAgentSlotActivations(db, kind);
  entry.pending = pending;
  byKind.set(kind, entry);

  try {
    const value = await pending;
    if (byKind.get(kind) === entry) {
      if (declaredActivationsCacheGeneration === startedGeneration) {
        byKind.set(kind, {
          generation: startedGeneration,
          expiresAt: Date.now() + cacheTtlMs,
          value,
        });
      } else {
        byKind.delete(kind);
      }
    }
    return value;
  } catch (error) {
    if (byKind.get(kind) === entry) {
      byKind.delete(kind);
    }
    throw error;
  }
}

/**
 * Warms the declared-slot activation cache in the background (e.g. overlapped
 * with task authorization) without surfacing an unhandled rejection if the
 * caller fails closed before reading activations.
 */
export function preloadDeclaredAgentSlotActivations(
  db: Db,
  kind: DeclaredSlotKind,
  cacheTtlMs = DEFAULT_DECLARED_AGENT_SLOT_ACTIVATIONS_CACHE_TTL_MS,
): Promise<void> {
  return loadDeclaredAgentSlotActivations(db, kind, cacheTtlMs).then(
    () => undefined,
    () => undefined,
  );
}

export function runtimeActivity(payload: Record<string, unknown> | null): { namespace: string; activityKey: string } | null {
  const valid = (value: unknown): value is string => typeof value === "string" && value.length > 0
    && Array.from(value).length <= 160 && !/[\u0000-\u001f\u007f]/.test(value);
  return payload && Object.keys(payload).length === 2 && valid(payload.namespace) && valid(payload.activityKey)
    ? { namespace: payload.namespace, activityKey: payload.activityKey } : null;
}

/** Core maps authenticated runtime facts to installed UI declarations. */
export async function readTaskPanelActivations(
  db: Db,
  companyId: string,
  runId: string,
  options?: ReadDeclaredAgentSlotOptions,
): Promise<TaskPanelActivation[]> {
  const { byActivation, declaredPayloads } = await loadDeclaredAgentSlotActivations(
    db,
    "taskSidePanel",
    options?.cacheTtlMs ?? 0,
  );
  if (byActivation.size === 0) return [];

  const activityExpr = sql<Record<string, unknown>>`${heartbeatRunEvents.payload}->'prpEvent'->'payload'`;
  const rows = await db
    .selectDistinct({
      payload: activityExpr,
    })
    .from(heartbeatRunEvents)
    .where(and(
      eq(heartbeatRunEvents.companyId, companyId),
      eq(heartbeatRunEvents.runId, runId),
      eq(heartbeatRunEvents.eventType, RUNTIME_ACTIVITY_EVENT),
      sql`${heartbeatRunEvents.payload}->'prpEvent'->>'sourceKind' = 'runner'`,
      sql`${heartbeatRunEvents.payload}->'prpEvent'->>'eventType' = ${RUNTIME_ACTIVITY_EVENT}`,
      matchesDeclaredActivitiesSql(activityExpr, declaredPayloads),
    ))
    .limit(128);

  const seen = new Set<string>();
  const activations: TaskPanelActivation[] = [];
  for (const { payload } of rows) {
    const activity = runtimeActivity(payload);
    if (!activity) continue;
    const matches = byActivation.get(activationLookupKey(activity.namespace, activity.activityKey));
    if (!matches) continue;
    for (const match of matches) {
      const key = `${match.pluginKey}:${match.slotId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      activations.push(match);
      if (activations.length >= 128) return activations;
    }
  }
  return activations;
}

/**
 * Lists runner-authenticated plugin chat-embed activations across every run on a
 * task (or agent chat conversation issue), ordered chronologically so the UI
 * can attach embeds to both live and settled turns.
 */
function readSettledRunChatEmbedsCache(
  db: Db,
  runCacheKey: string,
  now: number,
): CachedIssuePluginChatEmbed[] | null {
  const byRun = settledRunChatEmbedsCache.get(db);
  if (!byRun) return null;
  const entry = byRun.get(runCacheKey);
  if (!entry) return null;
  if (entry.generation !== declaredActivationsCacheGeneration || now >= entry.expiresAt) {
    byRun.delete(runCacheKey);
    return null;
  }
  byRun.delete(runCacheKey);
  byRun.set(runCacheKey, entry);
  return entry.embeds;
}

function writeSettledRunChatEmbedsCache(
  db: Db,
  runCacheKey: string,
  entry: SettledRunChatEmbedsCacheEntry,
): void {
  let byRun = settledRunChatEmbedsCache.get(db);
  if (!byRun) {
    byRun = new Map();
    settledRunChatEmbedsCache.set(db, byRun);
  }
  byRun.delete(runCacheKey);
  byRun.set(runCacheKey, entry);
  while (byRun.size > MAX_SETTLED_CHAT_EMBED_RUNS) {
    const oldestKey = byRun.keys().next().value;
    if (oldestKey === undefined) break;
    byRun.delete(oldestKey);
  }
}

export function buildIssuePluginChatEmbedsRunsQuery(companyId: string, issueId: string) {
  const isSettledExpr = sql`(${heartbeatRuns.finishedAt} IS NOT NULL AND ${heartbeatRuns.status} IN ('succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted'))`;
  return sql`SELECT ${heartbeatRuns.id} AS "id", ${heartbeatRuns.agentId} AS "agentId", ${isSettledExpr} AS "isSettled"
    FROM ${heartbeatRuns}
    WHERE ${heartbeatRuns.companyId} = ${companyId} AND ${heartbeatRuns.nativeIssueId} = ${issueId}
    UNION
    SELECT ${heartbeatRuns.id} AS "id", ${heartbeatRuns.agentId} AS "agentId", ${isSettledExpr} AS "isSettled"
    FROM ${heartbeatRuns}
    WHERE ${heartbeatRuns.companyId} = ${companyId} AND ${heartbeatRuns.issueId} = ${issueId}
    UNION
    SELECT ${heartbeatRuns.id} AS "id", ${heartbeatRuns.agentId} AS "agentId", ${isSettledExpr} AS "isSettled"
    FROM ${heartbeatRuns}
    WHERE ${heartbeatRuns.companyId} = ${companyId} AND (${heartbeatRuns.contextSnapshot} ->> 'issueId') = ${issueId}`;
}

export function buildIssuePluginChatEmbedsEventsQuery(
  companyId: string,
  runs: ReadonlyArray<{ id: string; agentId: string }>,
  declaredPayloads: ReadonlyArray<{ namespace: string; activityKey: string }>,
) {
  const activityExpr = sql<Record<string, unknown>>`${heartbeatRunEvents.payload}->'prpEvent'->'payload'`;
  const runIdsArrayLiteral = `{${runs.map((run) => run.id).join(",")}}`;
  const agentIdsArrayLiteral = `{${runs.map((run) => run.agentId).join(",")}}`;
  return sql`WITH "target_runs" AS (
      SELECT "id", "agent_id"
      FROM unnest(${runIdsArrayLiteral}::uuid[], ${agentIdsArrayLiteral}::uuid[]) AS "t"("id", "agent_id")
    )
    SELECT
      "target_runs"."id" AS "runId",
      "target_runs"."agent_id" AS "agentId",
      "embed_rows"."payload" AS "payload",
      "embed_rows"."lastSeq" AS "lastSeq",
      "embed_rows"."recordedAt" AS "recordedAt",
      "embed_rows"."recordedAtSortKey" AS "recordedAtSortKey"
    FROM "target_runs"
    CROSS JOIN LATERAL (
      SELECT
        ${activityExpr} AS "payload",
        max(${heartbeatRunEvents.seq})::double precision AS "lastSeq",
        max(${heartbeatRunEvents.createdAt}) AS "recordedAt",
        to_char(max(${heartbeatRunEvents.createdAt}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAtSortKey"
      FROM ${heartbeatRunEvents}
      WHERE ${heartbeatRunEvents.companyId} = ${companyId}
        AND ${heartbeatRunEvents.runId} = "target_runs"."id"
        AND ${heartbeatRunEvents.eventType} = ${RUNTIME_ACTIVITY_EVENT}
        AND ${heartbeatRunEvents.payload}->'prpEvent'->>'sourceKind' = 'runner'
        AND ${heartbeatRunEvents.payload}->'prpEvent'->>'eventType' = ${RUNTIME_ACTIVITY_EVENT}
        AND ${matchesDeclaredActivitiesSql(activityExpr, declaredPayloads)}
      GROUP BY ${activityExpr}
    ) AS "embed_rows"
    ORDER BY "embed_rows"."recordedAt" DESC, "embed_rows"."lastSeq" DESC
    LIMIT 256`;
}

export async function readIssuePluginChatEmbeds(
  db: Db,
  companyId: string,
  issueId: string,
  options?: ReadDeclaredAgentSlotOptions,
): Promise<IssuePluginChatEmbed[]> {
  const cacheTtlMs = options?.cacheTtlMs ?? 0;
  const { byActivation, declaredPayloads, signature } = await loadDeclaredAgentSlotActivations(
    db,
    "chatEmbed",
    cacheTtlMs,
  );
  if (byActivation.size === 0) return [];

  const matchingRuns = await db.execute<{
    id: string;
    agentId: string;
    isSettled: boolean;
  }>(buildIssuePluginChatEmbedsRunsQuery(companyId, issueId));
  if (matchingRuns.length === 0) return [];

  const useCache = cacheTtlMs > 0 && !is(db, PgTransaction);
  const now = Date.now();
  const deduped = new Map<string, CachedIssuePluginChatEmbed>();
  const uncachedRuns: Array<{ id: string; agentId: string; isSettled: boolean }> = [];

  for (const run of matchingRuns) {
    if (useCache && run.isSettled) {
      const cached = readSettledRunChatEmbedsCache(db, `${companyId}\u0000${run.id}\u0000${signature}`, now);
      if (cached !== null) {
        for (const cachedEntry of cached) {
          const { embed } = cachedEntry;
          const key = `${embed.runId}:${embed.pluginKey}:${embed.slotId}`;
          const existing = deduped.get(key);
          if (!existing || embed.lastSeq >= existing.embed.lastSeq) {
            deduped.set(key, cachedEntry);
          }
        }
        continue;
      }
    }
    uncachedRuns.push(run);
  }

  if (uncachedRuns.length > 0) {
    const freshSettledByRun = new Map<string, Map<string, CachedIssuePluginChatEmbed>>();
    for (const run of uncachedRuns) {
      if (useCache && run.isSettled) {
        freshSettledByRun.set(run.id, new Map());
      }
    }

    const rows = await db.execute<{
      runId: string;
      agentId: string;
      payload: Record<string, unknown> | null;
      lastSeq: number;
      recordedAt: Date | string;
      recordedAtSortKey?: string | null;
    }>(buildIssuePluginChatEmbedsEventsQuery(companyId, uncachedRuns, declaredPayloads));

    for (const row of [...rows].reverse()) {
      const activity = runtimeActivity(row.payload);
      if (!activity) continue;
      const matches = byActivation.get(activationLookupKey(activity.namespace, activity.activityKey));
      if (!matches) continue;
      const lastSeq = Number(row.lastSeq) || 0;
      const recordedAt = row.recordedAt instanceof Date
        ? row.recordedAt.toISOString()
        : new Date(String(row.recordedAt)).toISOString();
      const recordedAtSortKey = typeof row.recordedAtSortKey === "string" && row.recordedAtSortKey.length > 0
        ? row.recordedAtSortKey
        : recordedAt;
      const runSettledMap = freshSettledByRun.get(row.runId);
      for (const match of matches) {
        const key = `${row.runId}:${match.pluginKey}:${match.slotId}`;
        const nextEntry: CachedIssuePluginChatEmbed = {
          embed: {
            runId: row.runId,
            agentId: row.agentId,
            pluginKey: match.pluginKey,
            slotId: match.slotId,
            lastSeq,
            recordedAt,
          },
          recordedAtSortKey,
        };
        const existing = deduped.get(key);
        if (!existing || lastSeq >= existing.embed.lastSeq) {
          deduped.set(key, nextEntry);
        }
        if (runSettledMap) {
          const existingSettled = runSettledMap.get(key);
          if (!existingSettled || lastSeq >= existingSettled.embed.lastSeq) {
            runSettledMap.set(key, nextEntry);
          }
        }
      }
    }

    if (useCache && rows.length < 256 && freshSettledByRun.size > 0) {
      const expiresAt = Date.now() + cacheTtlMs;
      for (const [runId, runEmbeds] of freshSettledByRun) {
        writeSettledRunChatEmbedsCache(db, `${companyId}\u0000${runId}\u0000${signature}`, {
          generation: declaredActivationsCacheGeneration,
          expiresAt,
          embeds: [...runEmbeds.values()],
        });
      }
    }
  }

  const ordered = [...deduped.values()]
    .sort((a, b) => {
      if (a.recordedAtSortKey !== b.recordedAtSortKey) {
        return a.recordedAtSortKey < b.recordedAtSortKey ? -1 : 1;
      }
      const seqDiff = a.embed.lastSeq - b.embed.lastSeq;
      if (seqDiff !== 0) return seqDiff;
      const runDiff = a.embed.runId.localeCompare(b.embed.runId);
      if (runDiff !== 0) return runDiff;
      const pluginDiff = a.embed.pluginKey.localeCompare(b.embed.pluginKey);
      if (pluginDiff !== 0) return pluginDiff;
      return a.embed.slotId.localeCompare(b.embed.slotId);
    })
    .map((entry) => entry.embed);
  return ordered.length > 256 ? ordered.slice(-256) : ordered;
}
