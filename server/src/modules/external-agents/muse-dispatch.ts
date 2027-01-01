import { agents, externalAgentHolds as holds, heartbeatRuns, museAgentBindings as bindings,
  museMailboxItems, museRunnerAssignments as assignments, nativeRunFinalizations as owners, type Db } from "@paperclipai/db";
import { aiConnectionRouterBindingSchema } from "@paperclipai/shared";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, notExists, or, sql } from "drizzle-orm";
import { inUuidArray, isCanonicalUuid, textAsUuid } from "../../database-id-filter.js";
import { notifyQueuedRunDispatch } from "../../services/run-dispatch-notifications.js";
import { externalOverlapSubqueriesSql, type ExternalAdmissionTransaction } from "./admission.js";
import { assignmentStopFieldsSql, assignmentStopRequested } from "./dot-assignment-fencing.js";
import { museOfferStateSql } from "./muse-offer-delivery.js";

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

export function museStopHold() {
  return and(
    eq(holds.companyId, bindings.companyId), eq(holds.agentId, bindings.agentId), eq(holds.provider, "muse"),
    isNull(holds.releasedAt), isNotNull(holds.stopBoundary),
    or(eq(holds.workerUnknown, true), eq(holds.nativeEffectsUnknown, true)),
  );
}

function waitingForMuse(now: number) {
  return or(waitingForReceiver(now), isNotNull(holds.id));
}

export async function museDispatchMustWait(db: Db, companyId: string, agentId: string, bindingId: unknown) {
  if (typeof bindingId !== "string" || !isCanonicalUuid(bindingId)) return false;
  const [held] = await db.select({ id: bindings.id }).from(bindings).leftJoin(holds, museStopHold()).where(and(
    eq(bindings.id, bindingId), eq(bindings.companyId, companyId), eq(bindings.agentId, agentId),
    waitingForMuse(Date.now()),
  ));
  return !!held;
}

export function museDetectorCheckOverdue(contact: Date | null | undefined, now: number) {
  return !!contact && now - contact.getTime() > silenceLimitMs;
}

export type MuseQueueWait = "receiver" | "silent" | "worker" | "effects";

export async function museQueueWaitsByAgent(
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
  const waits = new Map<string, MuseQueueWait>();
  if (!bindingByAgent.size) return waits;
  const rows = await db.select({
    id: bindings.id, agentId: bindings.agentId, holdId: holds.id, effectsUnknown: holds.nativeEffectsUnknown,
    status: bindings.status,
  }).from(bindings).leftJoin(holds, museStopHold()).where(and(
    eq(bindings.companyId, companyId), inUuidArray(bindings.id, [...new Set(bindingByAgent.values())]),
    waitingForMuse(now.getTime()),
  ));
  for (const row of rows) {
    if (bindingByAgent.get(row.agentId) !== row.id || waits.get(row.agentId) === "effects") continue;
    waits.set(row.agentId, row.effectsUnknown ? "effects" : row.holdId ? "worker"
      : row.status === "ready" ? "silent" : "receiver");
  }
  return waits;
}

export function excludeWaitingMuseRuns(db: Db) {
  const bindingId = textAsUuid(sql`${agents.adapterConfig}->>'museBindingId'`);
  const held = db.select({ id: bindings.id }).from(bindings).leftJoin(holds, museStopHold()).where(and(
    eq(bindings.companyId, heartbeatRuns.companyId), eq(bindings.agentId, heartbeatRuns.agentId),
    eq(bindings.id, bindingId), waitingForMuse(Date.now()),
  ));
  return sql`case when ${heartbeatRuns.startedAt} is null and ${agents.adapterType} = 'paperclip_runner'
    and ${agents.adapterConfig}->>'provider' = 'muse'
    and ${agents.runtimeConfig}->'aiConnection'->>'mode' is distinct from 'router'
    then not exists (${held}) else true end`;
}

export function isReturningMuseReceiver(binding: Binding, now: number, contact?: Date) {
  return binding.status === "ready" && !!binding.verifiedReplyAt
    && (!contact || now - contact.getTime() <= silenceLimitMs)
    && (!binding.qualificationExpiresAt || binding.qualificationExpiresAt.getTime() > now)
    && museDetectorCheckOverdue(binding.receiverContactAt, now);
}

/** Caller holds the current binding lock. A contact can only request a normal
 * queue recheck. It cannot accept, retry, or grant authority to a run. */
export async function notifyWaitingMuseRuns(tx: Pick<Db, "select">, binding: Binding) {
  const [waiting] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, binding.companyId), eq(heartbeatRuns.agentId, binding.agentId),
    eq(heartbeatRuns.status, "queued"), isNull(heartbeatRuns.startedAt),
  )).limit(1);
  if (waiting) await notifyQueuedRunDispatch(tx, { companyId: binding.companyId });
  return waiting?.id;
}

export async function canWaitForMuseDispatch(tx: ExternalAdmissionTransaction, b: Binding, runId: string) {
  const [row] = await tx.execute<{
    busy: boolean; stop: typeof heartbeatRuns.$inferSelect.resultJson;
  }>(sql`select (busy."hasHold" or busy."hasMuse" or busy."hasClaimed" or busy."hasDirectWrite"
    or busy."dotBindingId" is not null) as busy, ${assignmentStopFieldsSql} as stop
    from ${heartbeatRuns} cross join (select ${externalOverlapSubqueriesSql(b.companyId, b.agentId)}) busy
    where ${heartbeatRuns.id} = ${runId} and ${heartbeatRuns.companyId} = ${b.companyId}
      and ${heartbeatRuns.agentId} = ${b.agentId} and ${heartbeatRuns.status} = 'queued'
      and ${heartbeatRuns.startedAt} is null`);
  return !!row && !row.busy && !assignmentStopRequested(row.stop);
}

export async function isReturningMuseOffer(tx: ExternalAdmissionTransaction, b: Binding, item: typeof museMailboxItems.$inferSelect) {
  if ((item.kind !== "assignment" && item.kind !== "follow_up") || !item.assignmentId ||
      item.references.assignmentId !== item.assignmentId) return false;
  const blocked = tx.select({ id: holds.id }).from(holds).where(and(
    eq(holds.companyId, b.companyId), eq(holds.agentId, b.agentId), isNull(holds.releasedAt),
    or(eq(holds.workerUnknown, true), eq(holds.nativeEffectsUnknown, true))));
  const now = new Date();
  const [offer] = await tx.select({ runId: assignments.runId, revision: assignments.revision, stop: assignmentStopFieldsSql,
    phase: heartbeatRuns.nativePhase, ref: museMailboxItems.references })
    .from(assignments)
    .innerJoin(museMailboxItems, and(eq(museMailboxItems.companyId, b.companyId), eq(museMailboxItems.bindingId, b.id),
      eq(museMailboxItems.bindingGeneration, b.generation), eq(museMailboxItems.assignmentId, assignments.id),
      sql`${museMailboxItems.kind} = 'assignment'`, gt(museMailboxItems.id, b.workerCursor),
      item.kind === "assignment" ? eq(museMailboxItems.id, item.id) : undefined))
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, assignments.runId), eq(heartbeatRuns.companyId, b.companyId),
      eq(heartbeatRuns.agentId, b.agentId), eq(heartbeatRuns.status, "running"),
      eq(heartbeatRuns.runtimeMode, "native"), eq(heartbeatRuns.nativeSessionId, textAsUuid(assignments.normalizedSessionId))))
    .innerJoin(owners, and(eq(owners.runId, assignments.runId), eq(owners.companyId, b.companyId),
      eq(owners.controllerGeneration, assignments.controllerGeneration), gt(owners.leaseExpiresAt, now)))
    .where(and(eq(assignments.id, item.assignmentId), eq(assignments.companyId, b.companyId), eq(assignments.agentId, b.agentId),
      eq(assignments.bindingId, b.id), eq(assignments.bindingGeneration, b.generation), eq(assignments.status, "offered"),
      isNull(assignments.nativeAcceptedAt), eq(museOfferStateSql(now), "waiting"), notExists(blocked)))
    .orderBy(asc(museMailboxItems.id)).limit(1);
  return !!offer && !assignmentStopRequested(offer.stop) && !["terminal_failure", "turn_stopping", "turn_stopped"].includes(offer.phase ?? "") &&
    !offer.ref.offerHeld && !offer.ref.offerPresented && offer.ref.assignmentId === item.assignmentId &&
    offer.runId === offer.ref.runId && offer.revision === offer.ref.revision;
}
