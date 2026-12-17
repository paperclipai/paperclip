import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { union } from "drizzle-orm/pg-core";
import { heartbeatRunEvents, heartbeatRuns, plugins, type Db } from "@paperclipai/db";
import type { IssuePluginChatEmbed, PaperclipPluginManifestV1 } from "@paperclipai/shared";

export const RUNTIME_ACTIVITY_EVENT = "runtime.activity.recorded";
export interface TaskPanelActivation { pluginKey: string; slotId: string }

interface DeclaredActivity {
  namespace: string;
  activityKey: string;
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

async function loadDeclaredAgentSlotActivations(
  db: Db,
  kind: "taskSidePanel" | "chatEmbed",
): Promise<{
  byActivation: Map<string, TaskPanelActivation[]>;
  declaredPayloads: DeclaredActivity[];
}> {
  const installedPlugins = await db
    .select({
      pluginKey: plugins.pluginKey,
      manifest: plugins.manifestJson,
    })
    .from(plugins)
    .where(ne(plugins.status, "uninstalled"));

  const byActivation = new Map<string, TaskPanelActivation[]>();
  const declaredPayloads: DeclaredActivity[] = [];
  for (const plugin of installedPlugins) {
    const slots = (plugin.manifest as PaperclipPluginManifestV1 | null | undefined)?.ui?.slots ?? [];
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

export function runtimeActivity(payload: Record<string, unknown> | null): { namespace: string; activityKey: string } | null {
  const valid = (value: unknown): value is string => typeof value === "string" && value.length > 0
    && Array.from(value).length <= 160 && !/[\u0000-\u001f\u007f]/.test(value);
  return payload && Object.keys(payload).length === 2 && valid(payload.namespace) && valid(payload.activityKey)
    ? { namespace: payload.namespace, activityKey: payload.activityKey } : null;
}

/** Core maps authenticated runtime facts to installed UI declarations. */
export async function readTaskPanelActivations(db: Db, companyId: string, runId: string): Promise<TaskPanelActivation[]> {
  const { byActivation, declaredPayloads } = await loadDeclaredAgentSlotActivations(db, "taskSidePanel");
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
): Promise<IssuePluginChatEmbed[]> {
  const { byActivation, declaredPayloads } = await loadDeclaredAgentSlotActivations(db, "chatEmbed");
  if (byActivation.size === 0) return [];

  const matchingRuns = await union(
    db
      .select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.nativeIssueId, issueId))),
    db
      .select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, issueId))),
    db
      .select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, companyId),
        sql`(${heartbeatRuns.contextSnapshot} ->> 'issueId') = ${issueId}`,
      )),
  );
  if (matchingRuns.length === 0) return [];

  const agentIdByRunId = new Map<string, string>();
  for (const run of matchingRuns) {
    agentIdByRunId.set(run.id, run.agentId);
  }
  const runIds = [...agentIdByRunId.keys()];

  const activityExpr = sql<Record<string, unknown>>`${heartbeatRunEvents.payload}->'prpEvent'->'payload'`;
  const rows = await db
    .select({
      runId: heartbeatRunEvents.runId,
      payload: activityExpr,
      lastSeq: sql<number>`max(${heartbeatRunEvents.seq})::double precision`,
      recordedAt: sql<Date | string>`max(${heartbeatRunEvents.createdAt})`,
    })
    .from(heartbeatRunEvents)
    .where(and(
      eq(heartbeatRunEvents.companyId, companyId),
      inArray(heartbeatRunEvents.runId, runIds),
      eq(heartbeatRunEvents.eventType, RUNTIME_ACTIVITY_EVENT),
      sql`${heartbeatRunEvents.payload}->'prpEvent'->>'sourceKind' = 'runner'`,
      sql`${heartbeatRunEvents.payload}->'prpEvent'->>'eventType' = ${RUNTIME_ACTIVITY_EVENT}`,
      matchesDeclaredActivitiesSql(activityExpr, declaredPayloads),
    ))
    .groupBy(heartbeatRunEvents.runId, activityExpr)
    .orderBy(sql`max(${heartbeatRunEvents.createdAt}) desc`, sql`max(${heartbeatRunEvents.seq}) desc`)
    .limit(256);

  const deduped = new Map<string, IssuePluginChatEmbed>();
  for (const row of [...rows].reverse()) {
    const activity = runtimeActivity(row.payload);
    if (!activity) continue;
    const agentId = agentIdByRunId.get(row.runId);
    if (!agentId) continue;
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
          agentId,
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
