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
}

interface DeclaredActivationsCacheEntry {
  generation: number;
  expiresAt: number;
  value?: DeclaredAgentSlotActivations;
  pending?: Promise<DeclaredAgentSlotActivations>;
}

let declaredActivationsCacheGeneration = 0;
const declaredActivationsCache = new WeakMap<
  Db,
  Map<DeclaredSlotKind, DeclaredActivationsCacheEntry>
>();

export function clearDeclaredAgentSlotActivationsCache(db?: Db): void {
  if (db) {
    declaredActivationsCache.delete(db);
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
  return { byActivation, declaredPayloads };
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
export async function readIssuePluginChatEmbeds(
  db: Db,
  companyId: string,
  issueId: string,
  options?: ReadDeclaredAgentSlotOptions,
): Promise<IssuePluginChatEmbed[]> {
  const { byActivation, declaredPayloads } = await loadDeclaredAgentSlotActivations(
    db,
    "chatEmbed",
    options?.cacheTtlMs ?? 0,
  );
  if (byActivation.size === 0) return [];

  const activityExpr = sql<Record<string, unknown>>`${heartbeatRunEvents.payload}->'prpEvent'->'payload'`;
  const rows = await db.execute<{
    runId: string;
    agentId: string;
    payload: Record<string, unknown> | null;
    lastSeq: number;
    recordedAt: Date | string;
  }>(sql`WITH "matching_runs" AS MATERIALIZED (
      SELECT ${heartbeatRuns.id} AS "id", ${heartbeatRuns.agentId} AS "agent_id"
      FROM ${heartbeatRuns}
      WHERE ${heartbeatRuns.companyId} = ${companyId} AND ${heartbeatRuns.nativeIssueId} = ${issueId}
      UNION
      SELECT ${heartbeatRuns.id} AS "id", ${heartbeatRuns.agentId} AS "agent_id"
      FROM ${heartbeatRuns}
      WHERE ${heartbeatRuns.companyId} = ${companyId} AND ${heartbeatRuns.issueId} = ${issueId}
      UNION
      SELECT ${heartbeatRuns.id} AS "id", ${heartbeatRuns.agentId} AS "agent_id"
      FROM ${heartbeatRuns}
      WHERE ${heartbeatRuns.companyId} = ${companyId} AND (${heartbeatRuns.contextSnapshot} ->> 'issueId') = ${issueId}
    )
    SELECT
      ${heartbeatRunEvents.runId} AS "runId",
      "matching_runs"."agent_id" AS "agentId",
      ${activityExpr} AS "payload",
      max(${heartbeatRunEvents.seq})::double precision AS "lastSeq",
      max(${heartbeatRunEvents.createdAt}) AS "recordedAt"
    FROM "matching_runs"
    INNER JOIN ${heartbeatRunEvents}
      ON ${heartbeatRunEvents.companyId} = ${companyId}
     AND ${heartbeatRunEvents.runId} = "matching_runs"."id"
    WHERE ${heartbeatRunEvents.eventType} = ${RUNTIME_ACTIVITY_EVENT}
      AND ${heartbeatRunEvents.payload}->'prpEvent'->>'sourceKind' = 'runner'
      AND ${heartbeatRunEvents.payload}->'prpEvent'->>'eventType' = ${RUNTIME_ACTIVITY_EVENT}
      AND ${matchesDeclaredActivitiesSql(activityExpr, declaredPayloads)}
    GROUP BY ${heartbeatRunEvents.runId}, "matching_runs"."agent_id", ${activityExpr}
    ORDER BY max(${heartbeatRunEvents.createdAt}) DESC, max(${heartbeatRunEvents.seq}) DESC
    LIMIT 256`);

  const deduped = new Map<string, IssuePluginChatEmbed>();
  for (const row of [...rows].reverse()) {
    const activity = runtimeActivity(row.payload);
    if (!activity) continue;
    const matches = byActivation.get(activationLookupKey(activity.namespace, activity.activityKey));
    if (!matches) continue;
    const lastSeq = Number(row.lastSeq) || 0;
    const recordedAt = row.recordedAt instanceof Date
      ? row.recordedAt.toISOString()
      : new Date(String(row.recordedAt)).toISOString();
    for (const match of matches) {
      const key = `${row.runId}:${match.pluginKey}:${match.slotId}`;
      const existing = deduped.get(key);
      if (!existing || lastSeq >= existing.lastSeq) {
        deduped.set(key, {
          runId: row.runId,
          agentId: row.agentId,
          pluginKey: match.pluginKey,
          slotId: match.slotId,
          lastSeq,
          recordedAt,
        });
      }
    }
  }
  return [...deduped.values()].slice(0, 256);
}
