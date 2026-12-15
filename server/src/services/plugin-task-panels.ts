import { and, eq, ne, or, sql } from "drizzle-orm";
import { heartbeatRunEvents, heartbeatRuns, plugins, type Db } from "@paperclipai/db";
import type { IssuePluginChatEmbed } from "@paperclipai/shared";

export const RUNTIME_ACTIVITY_EVENT = "runtime.activity.recorded";
export interface TaskPanelActivation { pluginKey: string; slotId: string }

export function runtimeActivity(payload: Record<string, unknown> | null): { namespace: string; activityKey: string } | null {
  const valid = (value: unknown): value is string => typeof value === "string" && value.length > 0
    && Array.from(value).length <= 160 && !/[\u0000-\u001f\u007f]/.test(value);
  return payload && Object.keys(payload).length === 2 && valid(payload.namespace) && valid(payload.activityKey)
    ? { namespace: payload.namespace, activityKey: payload.activityKey } : null;
}

/** Core maps authenticated runtime facts to installed UI declarations. */
export async function readTaskPanelActivations(db: Db, companyId: string, runId: string): Promise<TaskPanelActivation[]> {
  const rows = await db.selectDistinct({
    payload: sql<Record<string, unknown>>`${heartbeatRunEvents.payload}->'prpEvent'->'payload'`, manifest: plugins.manifestJson, pluginKey: plugins.pluginKey,
  }).from(heartbeatRunEvents)
    .innerJoin(plugins, sql`EXISTS (
      SELECT 1 FROM jsonb_array_elements(${plugins.manifestJson}->'ui'->'slots') AS declared_slot
      WHERE declared_slot->'taskSidePanel'->'activation' = ${heartbeatRunEvents.payload}->'prpEvent'->'payload'
    )`)
    .where(and(eq(heartbeatRunEvents.companyId, companyId), eq(heartbeatRunEvents.runId, runId),
      eq(heartbeatRunEvents.eventType, RUNTIME_ACTIVITY_EVENT), ne(plugins.status, "uninstalled"),
      sql`${heartbeatRunEvents.payload}->'prpEvent'->>'sourceKind' = 'runner'`,
      sql`${heartbeatRunEvents.payload}->'prpEvent'->>'eventType' = ${RUNTIME_ACTIVITY_EVENT}`)).limit(128);
  return rows.flatMap(({ payload, manifest, pluginKey }) => {
    const activity = runtimeActivity(payload);
    return activity ? (manifest.ui?.slots ?? []).filter(slot => slot.type === "detailTab"
      && slot.entityTypes?.includes("agent") && slot.taskSidePanel?.activation?.namespace === activity.namespace
      && slot.taskSidePanel?.activation?.activityKey === activity.activityKey)
      .map(slot => ({ pluginKey, slotId: slot.id })) : [];
  }).slice(0, 128);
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
  const activityExpr = sql<Record<string, unknown>>`${heartbeatRunEvents.payload}->'prpEvent'->'payload'`;
  const rows = await db.select({
    runId: heartbeatRuns.id,
    agentId: heartbeatRuns.agentId,
    payload: activityExpr,
    manifest: plugins.manifestJson,
    pluginKey: plugins.pluginKey,
    lastSeq: sql<number>`max(${heartbeatRunEvents.seq})::double precision`,
    recordedAt: sql<Date | string>`max(${heartbeatRunEvents.createdAt})`,
  })
    .from(heartbeatRunEvents)
    .innerJoin(heartbeatRuns, and(
      eq(heartbeatRuns.id, heartbeatRunEvents.runId),
      eq(heartbeatRuns.companyId, heartbeatRunEvents.companyId),
    ))
    .innerJoin(plugins, sql`EXISTS (
      SELECT 1 FROM jsonb_array_elements(${plugins.manifestJson}->'ui'->'slots') AS declared_slot
      WHERE declared_slot->'chatEmbed'->'activation' = ${heartbeatRunEvents.payload}->'prpEvent'->'payload'
    )`)
    .where(and(
      eq(heartbeatRunEvents.companyId, companyId),
      eq(heartbeatRunEvents.eventType, RUNTIME_ACTIVITY_EVENT),
      ne(plugins.status, "uninstalled"),
      or(
        eq(heartbeatRuns.nativeIssueId, issueId),
        eq(heartbeatRuns.issueId, issueId),
        sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
      ),
      sql`${heartbeatRunEvents.payload}->'prpEvent'->>'sourceKind' = 'runner'`,
      sql`${heartbeatRunEvents.payload}->'prpEvent'->>'eventType' = ${RUNTIME_ACTIVITY_EVENT}`,
    ))
    .groupBy(
      heartbeatRuns.id,
      heartbeatRuns.agentId,
      activityExpr,
      plugins.id,
      plugins.pluginKey,
      plugins.manifestJson,
    )
    .orderBy(sql`max(${heartbeatRunEvents.createdAt}) desc`, sql`max(${heartbeatRunEvents.seq}) desc`)
    .limit(256);

  const deduped = new Map<string, IssuePluginChatEmbed>();
  for (const row of [...rows].reverse()) {
    const activity = runtimeActivity(row.payload);
    if (!activity) continue;
    const lastSeq = Number(row.lastSeq) || 0;
    const recordedAt = row.recordedAt instanceof Date
      ? row.recordedAt.toISOString()
      : new Date(String(row.recordedAt)).toISOString();
    for (const slot of row.manifest.ui?.slots ?? []) {
      if (
        slot.type !== "detailTab"
        || !slot.entityTypes?.includes("agent")
        || slot.chatEmbed?.activation?.namespace !== activity.namespace
        || slot.chatEmbed?.activation?.activityKey !== activity.activityKey
      ) continue;
      const key = `${row.runId}:${row.pluginKey}:${slot.id}`;
      const existing = deduped.get(key);
      if (!existing || lastSeq >= existing.lastSeq) {
        deduped.set(key, {
          runId: row.runId,
          agentId: row.agentId,
          pluginKey: row.pluginKey,
          slotId: slot.id,
          lastSeq,
          recordedAt,
        });
      }
    }
  }
  return [...deduped.values()].slice(0, 256);
}
