import { randomUUID } from "node:crypto";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";

// exemptAgentIds names agents whose wakes and runs dispatch as usual while the
// drain holds every other agent (an operator keeps one agent at work during
// maintenance). An idle drain never has exemptions.
export type TaskDrainState = { startedAt: Date; expiresAt: Date | null; ownerId?: string; exemptAgentIds?: string[] };
type TaskDrainOptions = { ttlMs?: number | null; purpose?: "idle"; exemptAgentIds?: string[] };
let taskDrainState: TaskDrainState | null = null;
const expiryListeners = new Set<() => void>();
const changeListeners = new Set<() => void>();

function notifyDrainChanged() {
  for (const listener of changeListeners) listener();
}
export function subscribeTaskDrainChanges(listener: () => void) {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}
export function subscribeTaskDrainExpiry(listener: () => void) {
  expiryListeners.add(listener);
  return () => { expiryListeners.delete(listener); };
}

// The shared coordinator owns this process-local deadline and its shutdown.
// Reading admission can also establish expiry, so both paths notify the same
// listener. No database scan or recurring timer is needed while idle.
export function registerTaskDrainExpiryWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  onExpired: () => void,
) {
  const worker = coordinator.register(DELIVERY_QUEUES.taskDrainExpiry, {
    retryMs: 1000,
    runDuringDrain: true,
    bypassConcurrencyLimit: true,
    run: async () => { readTaskDrain(new Date()); },
    hasPending: async () => false,
    nextRunAt: () => taskDrainState?.expiresAt?.getTime() ?? null,
  });
  expiryListeners.add(onExpired);
  changeListeners.add(worker.wake);
  return {
    ready: worker.ready,
    async stop() {
      changeListeners.delete(worker.wake);
      expiryListeners.delete(onExpired);
      await worker.stop();
    },
  };
}

// Set while this server cannot renew its controller instance lease: it stops
// dispatching new work until the lease is renewed (or it exits). It never
// replaces an operator's drain and has no idle owner, so HTTP stays open.
let controllerLeaseQuiesce: TaskDrainState | null = null;
export function setControllerLeaseQuiesce(quiesced: boolean): void {
  if (quiesced === (controllerLeaseQuiesce !== null)) return;
  controllerLeaseQuiesce = quiesced ? { startedAt: new Date(), expiresAt: null } : null;
  notifyDrainChanged();
}

export function readTaskDrain(now: Date): TaskDrainState | null {
  if (taskDrainState?.expiresAt && taskDrainState.expiresAt.getTime() <= now.getTime()) {
    taskDrainState = null;
    for (const listener of expiryListeners) {
      try { listener(); } catch (error) { process.emitWarning(`Task drain expiry notification failed: ${String(error)}`); }
    }
  }
  return taskDrainState ?? controllerLeaseQuiesce;
}

export function computeTaskDrain(opts: TaskDrainOptions = {}): TaskDrainState {
  const startedAt = new Date();
  // Database UUIDs come back in lowercase, so store the names the same way.
  const exemptAgentIds = opts.purpose === "idle" ? []
    : [...new Set((opts.exemptAgentIds ?? []).map(id => id.toLowerCase()))];
  return { startedAt, expiresAt: opts.ttlMs == null ? null : new Date(startedAt.getTime() + opts.ttlMs),
    ...(opts.purpose === "idle" ? { ownerId: randomUUID() } : {}),
    ...(exemptAgentIds.length > 0 ? { exemptAgentIds } : {}) };
}

/** Agents the current drain lets run. Empty when no drain is on, and while
 * the controller lease hold is on: that safety hold exempts no agent. */
export function readTaskDrainExemptAgentIds(now: Date): string[] {
  const drain = readTaskDrain(now);
  if (!drain || controllerLeaseQuiesce) return [];
  return drain.exemptAgentIds ?? [];
}
// Run work in the heartbeat's tracked set, tagged with its agent (or with its
// run, when only the run is known), so the drain status can leave out the work
// of agents the drain exempts.
const runWorkTags = new WeakMap<object, { agentId: string } | { runId: string }>();
// Counted per run: a second execution of the same run may start and stop
// while the first still runs.
const executingRunAgents = new Map<string, { agentId: string; count: number }>();
export function tagAgentRunWork(work: object, agentId: string): void { runWorkTags.set(work, { agentId }); }
export function tagRunWork(work: object, runId: string): void { runWorkTags.set(work, { runId }); }
/** Record the agent of a run while it executes, for work tagged with that run.
 * Each call needs one matching `forgetExecutingRunAgent`. */
export function noteExecutingRunAgent(runId: string, agentId: string): void {
  const entry = executingRunAgents.get(runId);
  executingRunAgents.set(runId, { agentId, count: (entry?.count ?? 0) + 1 });
}
export function forgetExecutingRunAgent(runId: string): void {
  const entry = executingRunAgents.get(runId);
  if (!entry) return;
  if (entry.count <= 1) executingRunAgents.delete(runId);
  else entry.count--;
}
export function countExemptAgentRunWork(work: Iterable<object>, now: Date): number {
  const exempt = readTaskDrainExemptAgentIds(now);
  if (exempt.length === 0) return 0;
  let count = 0;
  for (const item of work) {
    const tag = runWorkTags.get(item);
    const agentId = !tag ? undefined : "agentId" in tag ? tag.agentId : executingRunAgents.get(tag.runId)?.agentId;
    if (agentId && exempt.includes(agentId.toLowerCase())) count++;
  }
  return count;
}

/** True when a drain is on and exempts no agent, so no agent work may start. */
export function isTaskDrainHoldingEveryAgent(now: Date): boolean {
  return readTaskDrain(now) !== null && readTaskDrainExemptAgentIds(now).length === 0;
}
/** True when a drain is on and does not exempt this agent. */
export function isAgentHeldByTaskDrain(agentId: string | null | undefined, now: Date): boolean {
  if (!readTaskDrain(now)) return false;
  return !(agentId && readTaskDrainExemptAgentIds(now).includes(agentId.toLowerCase()));
}

export function applyTaskDrain(drain: TaskDrainState): void {
  taskDrainState = drain;
  notifyDrainChanged();
}
export function startTaskDrain(opts: TaskDrainOptions = {}): TaskDrainState {
  const drain = computeTaskDrain(opts);
  applyTaskDrain(drain);
  return drain;
}
export function stopTaskDrain(): { wasActive: boolean } {
  const wasActive = readTaskDrain(new Date()) !== null && taskDrainState !== null;
  taskDrainState = null;
  notifyDrainChanged();
  return { wasActive };
}
export function isIdleTaskDrainActive(): boolean { return Boolean(readTaskDrain(new Date())?.ownerId); }

// Tokens count work until its actual promise settles, including after HTTP
// disconnects and after a cleanup batch has been removed from its input queue.
// The generation also catches work which starts AND finishes during a scan.
let generation = 0;
let active = 0;
const settledListeners = new Set<(settlingOwner?: object, settlingGeneration?: number) => void>();
/** Called (synchronously) whenever the last tracked work finishes. */
export function subscribeIdleWorkSettled(listener: (settlingOwner?: object, settlingGeneration?: number) => void): () => void {
  settledListeners.add(listener);
  return () => { settledListeners.delete(listener); };
}
export function beginIdleTrackedWork(owner?: object): () => void {
  generation++;
  active++;
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    active--;
    generation++;
    if (active === 0) for (const listener of settledListeners) {
      try { listener(owner, generation); } catch { /* a listener never blocks work accounting */ }
    }
  };
}
export function trackIdleWork<T>(work: Promise<T>): Promise<T> {
  const finish = beginIdleTrackedWork();
  return work.finally(finish);
}
export function idleWorkSnapshot() { return { generation, active }; }
