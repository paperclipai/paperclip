import { agents, heartbeatRuns, museAgentBindings as bindings, type Db } from "@paperclipai/db";
import { aiConnectionRouterBindingSchema } from "@paperclipai/shared";
import { and, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { inUuidArray, isCanonicalUuid, textAsUuid } from "../../database-id-filter.js";
import { notifyQueuedRunDispatch } from "../../services/run-dispatch-notifications.js";

export const MUSE_CONTACT_PERSISTENCE_LAG_MS = 30_000;
const silenceLimitMs = 60_000 + MUSE_CONTACT_PERSISTENCE_LAG_MS;
type Binding = typeof bindings.$inferSelect;

// Updating the agent's configuration wakes the queue before a replacement
// detector has proved its identity. Wait for its authenticated reply too.
function waitingForReceiver(now: number) {
  return and(
    isNull(bindings.revokedAt),
    or(inArray(bindings.status, ["pairing", "connected"]),
      and(eq(bindings.status, "ready"), lt(bindings.receiverContactAt, new Date(now - silenceLimitMs)))),
    or(isNull(bindings.qualificationExpiresAt), gt(bindings.qualificationExpiresAt, new Date(now))),
  );
}

export async function museDispatchMustWait(db: Db, companyId: string, agentId: string, bindingId: unknown) {
  if (typeof bindingId !== "string" || !isCanonicalUuid(bindingId)) return false;
  const [held] = await db.select({ id: bindings.id }).from(bindings).where(and(
    eq(bindings.id, bindingId), eq(bindings.companyId, companyId), eq(bindings.agentId, agentId),
    waitingForReceiver(Date.now()),
  ));
  return !!held;
}

export async function museReceiverWaitAgentIds(
  db: Pick<Db, "select">,
  companyId: string,
  queuedAgents: readonly Pick<typeof agents.$inferSelect, "id" | "companyId" | "adapterType" | "adapterConfig" | "runtimeConfig">[],
  now: Date,
) {
  const bindingByAgent = new Map<string, string>();
  for (const agent of queuedAgents) {
    const { provider, museBindingId } = agent.adapterConfig;
    if (agent.companyId !== companyId || agent.adapterType !== "paperclip_runner" || provider !== "muse"
        || typeof museBindingId !== "string" || !isCanonicalUuid(museBindingId)
        || aiConnectionRouterBindingSchema.safeParse(agent.runtimeConfig?.aiConnection).success) continue;
    bindingByAgent.set(agent.id, museBindingId);
  }
  const heldAgentIds = new Set<string>();
  if (!bindingByAgent.size) return heldAgentIds;
  const rows = await db.select({ id: bindings.id, agentId: bindings.agentId }).from(bindings).where(and(
    eq(bindings.companyId, companyId), inUuidArray(bindings.id, [...new Set(bindingByAgent.values())]),
    waitingForReceiver(now.getTime()),
  ));
  for (const row of rows) {
    if (bindingByAgent.get(row.agentId) === row.id) heldAgentIds.add(row.agentId);
  }
  return heldAgentIds;
}

/** Parked work is driven by the receiver, not the generic queue redrive timer. */
export function excludeWaitingMuseRuns(db: Db) {
  const bindingId = textAsUuid(sql`${agents.adapterConfig}->>'museBindingId'`);
  const held = db.select({ id: bindings.id }).from(bindings).where(and(
    eq(bindings.companyId, heartbeatRuns.companyId), eq(bindings.agentId, heartbeatRuns.agentId),
    eq(bindings.id, bindingId), waitingForReceiver(Date.now()),
  ));
  return sql`case when ${heartbeatRuns.startedAt} is null and ${agents.adapterType} = 'paperclip_runner'
    and ${agents.adapterConfig}->>'provider' = 'muse'
    and ${agents.runtimeConfig}->'aiConnection'->>'mode' is distinct from 'router'
    then not exists (${held}) else true end`;
}

export function isReturningMuseReceiver(binding: Binding, now: number, contact?: Date) {
  return binding.status === "ready" && !!binding.verifiedReplyAt && !!binding.receiverContactAt
    && (!contact || now - contact.getTime() <= silenceLimitMs)
    && (!binding.qualificationExpiresAt || binding.qualificationExpiresAt.getTime() > now)
    && now - binding.receiverContactAt.getTime() > silenceLimitMs;
}

/** Caller holds the current binding lock. A contact can only request a normal
 * queue recheck. It cannot accept, retry, or grant authority to a run. */
export async function notifyWaitingMuseRuns(tx: Pick<Db, "select">, binding: Binding) {
  const [waiting] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, binding.companyId), eq(heartbeatRuns.agentId, binding.agentId),
    eq(heartbeatRuns.status, "queued"), isNull(heartbeatRuns.startedAt),
  )).limit(1);
  if (waiting) await notifyQueuedRunDispatch(tx, { companyId: binding.companyId });
}
